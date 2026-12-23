import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Config } from "./config.js";
import { loginPage } from "./login-page.js";

export const SCOPE = "hub";

export type AppName = "ChatGPT" | "Claude" | "Gemini";

/** Google sends every one of these when it registers, so all must be accepted. */
const GOOGLE_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);

/** Which app owns a login callback address. Undefined means it isn't one we know. */
export function appForRedirect(uri: string): AppName | undefined {
  if (!URL.canParse(uri)) return undefined;
  const url = new URL(uri);
  if (url.protocol !== "https:" || url.port || url.username || url.password) return undefined;
  switch (url.hostname) {
    case "chatgpt.com":
      return url.pathname === "/connector_platform_oauth_redirect" ||
        /^\/connector\/oauth\/[\w-]+$/.test(url.pathname)
        ? "ChatGPT"
        : undefined;
    case "claude.ai":
    case "claude.com":
      return url.pathname === "/api/mcp/auth_callback" ? "Claude" : undefined;
    default:
      return GOOGLE_HOSTS.has(url.hostname) &&
        /^\/[ra]\/user_bound_custom-mcp-[\w.-]+$/.test(url.pathname)
        ? "Gemini"
        : undefined;
  }
}

const CODE_TTL = 5 * 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 90 * 24 * 60 * 60;

interface Payloads {
  client: { redirectUris: string[]; name?: string; public: boolean };
  code: { clientId: string; redirectUri: string; challenge: string; jti: string };
  access: { clientId: string; app: string };
  refresh: { clientId: string };
}

const now = () => Math.floor(Date.now() / 1000);
const digest = (value: string) => createHash("sha256").update(value).digest();
/** Client IDs are long signed strings, so tokens carry a fingerprint instead. */
const fingerprint = (clientId: string) => digest(clientId).toString("base64url");

const safeEqual = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/**
 * A single-user OAuth 2.1 authorization server.
 *
 * Every credential is a signed, self-describing string, so nothing needs a
 * database and connections survive restarts. Rotating AUTH_SECRET revokes
 * everything at once; there is no way to revoke a single token.
 */
export class PasswordOAuthProvider implements OAuthServerProvider {
  /**
   * Authorization codes already redeemed, mapped to when they expire. Kept per
   * instance, so on a multi-instance host PKCE is what stops a stolen code.
   */
  private readonly usedCodes = new Map<string, number>();

  constructor(
    private readonly config: Pick<
      Config,
      "password" | "authSecret" | "mcpUrl" | "allowedRedirectUris"
    >,
  ) {}

  readonly clientsStore: OAuthRegisteredClientsStore = {
    getClient: (clientId) => {
      const data = this.unseal("client", clientId);
      if (!data) return undefined;
      return {
        client_id: clientId,
        client_name: data.name,
        redirect_uris: data.redirectUris,
        client_secret: data.public ? undefined : this.clientSecret(clientId),
      };
    },
    registerClient: (client) => {
      // Registration is open to the internet. Pinning redirect URIs means a
      // stranger's login link can never deliver a code to their own site.
      for (const uri of client.redirect_uris) {
        if (!this.isAllowedRedirect(uri)) {
          throw new InvalidClientMetadataError(`redirect_uri is not allowed: ${uri}`);
        }
      }
      const isPublic = client.token_endpoint_auth_method === "none";
      const name = client.client_name?.slice(0, 80);
      const clientId = this.seal("client", {
        redirectUris: client.redirect_uris,
        name,
        public: isPublic,
      });
      return {
        client_id: clientId,
        client_id_issued_at: now(),
        client_name: name,
        redirect_uris: client.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: isPublic ? "none" : "client_secret_post",
        ...(isPublic
          ? {}
          : { client_secret: this.clientSecret(clientId), client_secret_expires_at: 0 }),
      };
    },
  };

  /** Shows the login form on GET and handles its submission on POST. */
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    this.checkResource(params.resource);
    if (params.scopes?.some((scope) => scope && scope !== SCOPE)) {
      throw new InvalidScopeError(`The only supported scope is ${SCOPE}`);
    }

    const submitted: unknown = res.req.method === "POST" ? res.req.body?.password : undefined;
    if (typeof submitted === "string" && safeEqual(submitted, this.config.password)) {
      const target = new URL(params.redirectUri);
      target.searchParams.set(
        "code",
        this.seal(
          "code",
          {
            clientId: fingerprint(client.client_id),
            redirectUri: params.redirectUri,
            challenge: params.codeChallenge,
            jti: randomUUID(),
          },
          CODE_TTL,
        ),
      );
      if (params.state !== undefined) target.searchParams.set("state", params.state);
      res.redirect(303, target.href);
      return;
    }

    const failed = submitted !== undefined;
    res
      .status(failed ? 401 : 200)
      .set({
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      })
      .type("html")
      .send(
        loginPage({
          app: appForRedirect(params.redirectUri) ?? client.client_name ?? "An app",
          redirectHost: new URL(params.redirectUri).host,
          failed,
          fields: {
            client_id: client.client_id,
            redirect_uri: params.redirectUri,
            response_type: "code",
            code_challenge: params.codeChallenge,
            code_challenge_method: "S256",
            scope: params.scopes?.join(" "),
            state: params.state,
            resource: params.resource?.href,
          },
        }),
      );
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    return this.openCode(client, authorizationCode).challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    this.checkResource(resource);
    const code = this.openCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request");
    }
    for (const [jti, expiry] of this.usedCodes) {
      if (expiry < now()) this.usedCodes.delete(jti);
    }
    this.usedCodes.set(code.jti, now() + CODE_TTL);
    return this.issueTokens(client);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    this.checkResource(resource);
    if (scopes?.some((scope) => scope && scope !== SCOPE)) {
      throw new InvalidScopeError(`The only supported scope is ${SCOPE}`);
    }
    const token = this.unseal("refresh", refreshToken);
    if (!token || token.clientId !== fingerprint(client.client_id)) {
      throw new InvalidGrantError("Refresh token is invalid or expired");
    }
    return this.issueTokens(client);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const data = this.unseal("access", token);
    if (!data) throw new InvalidTokenError("Access token is invalid or expired");
    return {
      token,
      clientId: data.clientId,
      scopes: [SCOPE],
      extra: { app: data.app },
      expiresAt: data.exp,
      resource: this.config.mcpUrl,
    };
  }

  private issueTokens(client: OAuthClientInformationFull): OAuthTokens {
    const clientId = fingerprint(client.client_id);
    // The callback address is the only trustworthy sign of which app this is.
    const app = appForRedirect(client.redirect_uris[0] ?? "") ?? client.client_name ?? "Another app";
    return {
      access_token: this.seal("access", { clientId, app }, ACCESS_TTL),
      refresh_token: this.seal("refresh", { clientId }, REFRESH_TTL),
      token_type: "Bearer",
      expires_in: ACCESS_TTL,
      scope: SCOPE,
    };
  }

  private openCode(client: OAuthClientInformationFull, value: string) {
    const code = this.unseal("code", value);
    if (!code || code.clientId !== fingerprint(client.client_id) || this.usedCodes.has(code.jti)) {
      throw new InvalidGrantError("Authorization code is invalid, expired, or already used");
    }
    return code;
  }

  private checkResource(resource?: URL) {
    const strip = (url: URL) => url.href.replace(/\/$/, "");
    if (resource && strip(resource) !== strip(this.config.mcpUrl)) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.config.mcpUrl.href}`);
    }
  }

  private isAllowedRedirect(uri: string): boolean {
    return this.config.allowedRedirectUris.includes(uri) || appForRedirect(uri) !== undefined;
  }

  private clientSecret(clientId: string): string {
    return this.sign(`client-secret.${clientId}`);
  }

  private sign(value: string): string {
    return createHmac("sha256", this.config.authSecret).update(value).digest("base64url");
  }

  /** The kind and audience are signed too, so one credential can't pass as another. */
  private signature(kind: keyof Payloads, body: string): string {
    return this.sign(`${kind}.${this.config.mcpUrl.href}.${body}`);
  }

  private seal<K extends keyof Payloads>(kind: K, data: Payloads[K], ttl?: number): string {
    const payload = { ...data, exp: ttl === undefined ? undefined : now() + ttl };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${this.signature(kind, body)}`;
  }

  private unseal<K extends keyof Payloads>(
    kind: K,
    value: string,
  ): (Payloads[K] & { exp?: number }) | undefined {
    const [body, signature, extra] = value.split(".");
    if (!body || !signature || extra !== undefined) return undefined;
    if (!safeEqual(signature, this.signature(kind, body))) return undefined;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    if (payload.exp !== undefined && payload.exp <= now()) return undefined;
    return payload;
  }
}
