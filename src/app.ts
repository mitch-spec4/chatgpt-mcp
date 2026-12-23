import express, { type ErrorRequestHandler, type Express } from "express";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { PasswordOAuthProvider, SCOPE } from "./auth.js";
import type { Config } from "./config.js";
import { createMcpServer } from "./mcp.js";
import type { Provider } from "./providers/types.js";

export function createApp(
  config: Config,
  providers: { claude?: Provider; gemini?: Provider },
): Express {
  const app = express();
  app.disable("x-powered-by");
  // A public HTTPS deployment sits behind one TLS-terminating proxy. Trusting it
  // makes the OAuth rate limits count real clients instead of the proxy.
  if (config.publicUrl.protocol === "https:") app.set("trust proxy", 1);

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  const auth = new PasswordOAuthProvider(config);
  app.use(
    mcpAuthRouter({
      provider: auth,
      issuerUrl: config.publicUrl,
      resourceServerUrl: config.mcpUrl,
      resourceName: "Claude and Gemini",
      scopesSupported: [SCOPE],
    }),
  );

  // Authentication comes first so strangers can't make the server parse large bodies.
  app.use(
    "/mcp",
    requireBearerAuth({
      verifier: auth,
      requiredScopes: [SCOPE],
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.mcpUrl),
      expectedResource: config.mcpUrl,
    }),
    express.json({ limit: "4mb" }),
  );

  // Stateless: each request gets its own server, so any instance can handle it.
  app.post("/mcp", async (req, res) => {
    const server = createMcpServer({ ...providers, timeoutMs: config.modelTimeoutMs });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // Closing also aborts model calls still running for a client that went away.
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  app.all("/mcp", (_req, res) => {
    res.status(405).set("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed" },
      id: null,
    });
  });

  const onError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    const status = typeof error?.status === "number" ? error.status : 500;
    if (status >= 500) console.error(error);
    res.status(status).json({
      jsonrpc: "2.0",
      error: {
        code: status >= 500 ? -32603 : -32600,
        message: status >= 500 ? "Internal error" : "Invalid request",
      },
      id: null,
    });
  };
  app.use(onError);

  return app;
}
