import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createApp } from "../src/app.js";
import { type Config, loadConfig } from "../src/config.js";
import { createClaude } from "../src/providers/claude.js";
import { createGemini } from "../src/providers/gemini.js";

const PASSWORD = "correct horse battery";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector/oauth/abc_123";

/** Stands in for both model APIs, so the real SDK clients are exercised. */
type Reply = { status?: number; body?: unknown; sse?: { type: string }[]; hang?: boolean };
let claudeReplies: Reply[] = [];
let geminiReplies: Reply[] = [];
let requests: { url: string; body: any }[] = [];
let abortedUpstream = 0;

const upstream = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const url = req.url!;
    requests.push({ url, body: JSON.parse(raw) });
    const reply = (url.startsWith("/v1/messages") ? claudeReplies : geminiReplies).shift();
    if (!reply) return void res.writeHead(400).end("{}");
    if (reply.hang) return void res.on("close", () => abortedUpstream++);
    if (reply.sse) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of reply.sse) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      return void res.end();
    }
    res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
});

function claudeSays(text: string, stopReason = "end_turn", citations?: object[]): Reply {
  const usage = { input_tokens: 1, output_tokens: 1 };
  return {
    sse: [
      {
        type: "message_start",
        message: {
          id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6",
          content: [], stop_reason: null, stop_sequence: null, usage,
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "", citations: citations ? [] : null },
      },
      ...(citations ?? []).map((citation) => ({
        type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation },
      })),
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage },
      { type: "message_stop" },
    ] as { type: string }[],
  };
}

const geminiSays = (text: string, status = "completed", annotations: object[] = []): Reply => ({
  body: {
    id: "i_1",
    model: "gemini-4-carbon",
    status,
    steps: [{ type: "model_output", content: [{ type: "text", text, annotations }] }],
  },
});

let base: string;
let config: Config;
const app = http.createServer();

before(async () => {
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  config = {
    ...loadConfig({
      ANTHROPIC_API_KEY: "a",
      GEMINI_API_KEY: "g",
      CONNECTOR_PASSWORD: PASSWORD,
      AUTH_SECRET: "s".repeat(32),
      PUBLIC_URL: base,
    }),
    modelTimeoutMs: 700,
  };
  app.on(
    "request",
    createApp(config, {
      claude: createClaude({ apiKey: "a", model: config.claudeModel, baseURL: upstreamUrl }),
      gemini: createGemini({ apiKey: "g", model: config.geminiModel, baseUrl: upstreamUrl }),
    }),
  );
});

after(() => {
  for (const server of [app, upstream]) {
    server.closeAllConnections();
    server.close();
  }
});

beforeEach(() => {
  claudeReplies = [];
  geminiReplies = [];
  requests = [];
  abortedUpstream = 0;
});

const register = (redirect = CHATGPT_REDIRECT, method = "none") =>
  fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirect],
      client_name: "<b>ChatGPT</b>",
      token_endpoint_auth_method: method,
    }),
  });

const form = (path: string, fields: Record<string, string>) =>
  fetch(`${base}${path}`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams(fields),
  });

async function authorize(method = "none", password = PASSWORD) {
  const client: any = await (await register(CHATGPT_REDIRECT, method)).json();
  const verifier = randomBytes(32).toString("base64url");
  const params = {
    client_id: client.client_id as string,
    redirect_uri: CHATGPT_REDIRECT,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "st&ate",
    scope: "models:ask",
    resource: config.mcpUrl.href,
  };
  const page = await fetch(`${base}/authorize?${new URLSearchParams(params)}`);
  const response = await form("/authorize", { ...params, password });
  const location = response.headers.get("location");
  return {
    client, verifier, page, response, params,
    redirect: location ? new URL(location) : undefined,
  };
}

async function login(method = "none") {
  const { client, verifier, redirect } = await authorize(method);
  const grant: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: client.client_id,
    code: redirect!.searchParams.get("code")!,
    code_verifier: verifier,
    redirect_uri: CHATGPT_REDIRECT,
    resource: config.mcpUrl.href,
    ...(client.client_secret ? { client_secret: client.client_secret } : {}),
  };
  const response = await form("/token", grant);
  assert.equal(response.status, 200);
  return { client, grant, tokens: (await response.json()) as any };
}

let cachedToken: string | undefined;
async function connect() {
  cachedToken ??= (await login()).tokens.access_token as string;
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${cachedToken}` } },
    }),
  );
  return client;
}

async function call(name: string, args: Record<string, unknown>) {
  const client = await connect();
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  await client.close();
  return {
    isError: result.isError ?? false,
    texts: result.content.map((c) => (c.type === "text" ? c.text : "")),
  };
}

test("unauthenticated requests point to discoverable OAuth metadata", async () => {
  const response = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
  assert.equal(response.status, 401);
  const url = /resource_metadata="([^"]+)"/.exec(response.headers.get("www-authenticate")!)![1]!;
  const resource: any = await (await fetch(url)).json();
  assert.equal(resource.resource, `${base}/mcp`);
  const server: any = await (
    await fetch(new URL("/.well-known/oauth-authorization-server", resource.authorization_servers[0]))
  ).json();
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.equal(server.registration_endpoint, `${base}/register`);
});

test("only ChatGPT redirect URIs can register", async () => {
  for (const uri of [
    "https://evil.example/connector/oauth/x",
    "https://chatgpt.com.evil.example/connector/oauth/x",
    "https://chatgpt.com/other",
    "https://chatgpt.com/connector/oauth/../../other",
    "http://chatgpt.com/connector/oauth/x",
  ]) {
    assert.equal((await register(uri)).status, 400, uri);
  }
  assert.equal((await register("https://chatgpt.com/connector_platform_oauth_redirect")).status, 201);
});

test("login page escapes the client name and a wrong password yields no code", async () => {
  const { page, response, redirect } = await authorize("none", "wrong");
  const html = await page.text();
  assert.ok(!html.includes("<b>ChatGPT</b>"));
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal(response.status, 401);
  assert.equal(redirect, undefined);
});

test("codes keep state, work once, and need the right verifier", async () => {
  const { redirect, client } = await authorize();
  assert.equal(redirect!.searchParams.get("state"), "st&ate");
  const bad = await form("/token", {
    grant_type: "authorization_code",
    client_id: client.client_id,
    code: redirect!.searchParams.get("code")!,
    code_verifier: "x".repeat(43),
  });
  assert.equal(bad.status, 400);

  const { grant } = await login();
  assert.equal((await form("/token", grant)).status, 400, "replayed code");
});

test("refresh works, and tokens can't stand in for each other or another client", async () => {
  const { client, tokens } = await login("client_secret_post");
  const refresh = {
    grant_type: "refresh_token",
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token: tokens.refresh_token,
  };
  assert.equal((await form("/token", refresh)).status, 200);
  assert.equal((await form("/token", { ...refresh, client_secret: "nope" })).status, 400);
  assert.equal((await form("/token", { ...refresh, refresh_token: tokens.access_token })).status, 400);
  const other: any = await (await register("https://chatgpt.com/connector/oauth/other")).json();
  assert.equal(
    (await form("/token", { ...refresh, client_id: other.client_id })).status, 400,
  );
  for (const token of [tokens.refresh_token, `${tokens.access_token}x`, "a.b", "%%%"]) {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 401);
  }
});

test("lists read-only tools", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["ask_both", "ask_claude", "ask_gemini"]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint));
  await client.close();
});

test("ask_claude resumes paused searches and lists sources once", async () => {
  const cite = {
    type: "web_search_result_location", url: "https://a.example", title: "A",
    cited_text: "x", encrypted_index: "e",
  };
  claudeReplies = [claudeSays("One. ", "pause_turn", [cite]), claudeSays("Two.", "end_turn", [cite])];
  const { isError, texts } = await call("ask_claude", { prompt: "hi", web_search: true, effort: "low" });
  assert.equal(isError, false);
  assert.match(texts[0]!, /^One\. Two\.\n\nSources:\n- A: https:\/\/a\.example\n\n\[Answered by claude-opus-5-6\]$/);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.body.output_config.effort, "low");
  assert.equal(requests[0]!.body.tools[0].name, "web_search");
  assert.equal(requests[1]!.body.messages.length, 2);
});

test("ask_claude reports refusals and truncation", async () => {
  claudeReplies = [claudeSays("partial", "refusal"), claudeSays("long", "max_tokens")];
  const refused = await call("ask_claude", { prompt: "hi" });
  assert.equal(refused.isError, true);
  assert.match(refused.texts[0]!, /declined/);
  assert.match((await call("ask_claude", { prompt: "hi" })).texts[0]!, /cut off/);
});

test("ask_gemini returns text and sources without storing the interaction", async () => {
  geminiReplies = [
    geminiSays("Hello", "completed", [{ type: "url_citation", url: "https://b.example", title: "B" }]),
  ];
  const { isError, texts } = await call("ask_gemini", { prompt: "hi", web_search: true });
  assert.equal(isError, false);
  assert.match(texts[0]!, /^Hello\n\nSources:\n- B: https:\/\/b\.example/);
  assert.equal(requests[0]!.body.store, false);
  assert.deepEqual(requests[0]!.body.tools, [{ type: "google_search" }]);
});

test("ask_both keeps the good answer when one model fails", async () => {
  claudeReplies = [claudeSays("From Claude")];
  geminiReplies = [{ status: 401, body: { error: { code: 401, message: "secret detail" } } }];
  const { isError, texts } = await call("ask_both", { prompt: "hi" });
  assert.equal(isError, false);
  assert.match(texts[0]!, /# Claude\n\nFrom Claude/);
  assert.match(texts[1]!, /# Gemini \(failed\)\n\nGemini rejected this server's API key/);
});

test("slow models time out promptly and the upstream call is dropped", async () => {
  claudeReplies = [{ hang: true }];
  geminiReplies = [{ hang: true }];
  const started = Date.now();
  const { isError, texts } = await call("ask_both", { prompt: "hi" });
  assert.equal(isError, true);
  assert.ok(texts.every((t) => t.includes("took longer than")));
  assert.ok(Date.now() - started < 2500, "did not retry after the timeout");
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(abortedUpstream, 2);
  assert.equal(requests.length, 2);
});

test("a client that disconnects cancels the model call", async () => {
  await connect();
  claudeReplies = [{ hang: true }];
  const controller = new AbortController();
  const pending = fetch(`${base}/mcp`, {
    method: "POST",
    signal: controller.signal,
    headers: {
      authorization: `Bearer ${cachedToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "ask_claude", arguments: { prompt: "hi" } },
    }),
  }).then((r) => r.text());
  while (requests.length === 0) await new Promise((done) => setTimeout(done, 10));
  controller.abort();
  await assert.rejects(pending);
  await new Promise((done) => setTimeout(done, 150));
  assert.equal(abortedUpstream, 1);
});

test("config rejects missing keys, weak secrets, and a PUBLIC_URL with a path", () => {
  const good = {
    ANTHROPIC_API_KEY: "a", CONNECTOR_PASSWORD: PASSWORD,
    AUTH_SECRET: "s".repeat(32), PUBLIC_URL: "https://x.example",
  };
  assert.equal(loadConfig({ ...good, PORT: "" }).port, 3000);
  assert.throws(() => loadConfig({ ...good, ANTHROPIC_API_KEY: "" }), /GEMINI_API_KEY/);
  assert.throws(() => loadConfig({ ...good, AUTH_SECRET: "short" }), /AUTH_SECRET/);
  assert.throws(() => loadConfig({ ...good, PUBLIC_URL: "https://x.example/mcp" }), /PUBLIC_URL/);
});
