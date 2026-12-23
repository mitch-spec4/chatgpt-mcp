import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createApp } from "../src/app.js";
import { appForRedirect } from "../src/auth.js";
import { type Config, loadConfig } from "../src/config.js";
import { createChatGPT } from "../src/providers/chatgpt.js";
import { createClaude } from "../src/providers/claude.js";
import { createGemini } from "../src/providers/gemini.js";
import { localSpace, type RemoteFile, remoteSpace } from "../src/space.js";
import { SharedStore } from "../src/store.js";

const PASSWORD = "correct horse battery";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector/oauth/abc_123";
const GEMINI_REDIRECTS = ["", "-sandbox", "-test"].flatMap((env) =>
  ["r", "a"].map(
    (kind) =>
      `https://oauth-redirect${env}.googleusercontent.com/${kind}/user_bound_custom-mcp-1a2b-hub_example_com`,
  ),
);
const REDIRECTS = {
  ChatGPT: [CHATGPT_REDIRECT],
  Claude: ["https://claude.ai/api/mcp/auth_callback"],
  Gemini: GEMINI_REDIRECTS,
};
type App = keyof typeof REDIRECTS;

/** Stands in for all three model APIs, so the real SDK clients are exercised. */
type Reply = { status?: number; body?: unknown; sse?: { type: string }[]; hang?: boolean };
let chatgptReplies: Reply[] = [];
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
    const replies = url.startsWith("/v1/messages")
      ? claudeReplies
      : url.startsWith("/v1/interactions")
        ? geminiReplies
        : chatgptReplies;
    const reply = replies.shift();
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

const chatgptSays = (text: string, annotations: object[] = []): Reply => ({
  body: {
    id: "r_1", object: "response", model: "gpt-6.2-sol", status: "completed",
    output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text, annotations }] },
    ],
  },
});

let base: string;
let config: Config;
const app = http.createServer();
const space = localSpace(new SharedStore(":memory:"));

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
      space,
      providers: [
        createChatGPT({ apiKey: "o", model: config.chatgptModel, baseURL: `${upstreamUrl}/v1` }),
        createClaude({ apiKey: "a", model: config.claudeModel, baseURL: upstreamUrl }),
        createGemini({ apiKey: "g", model: config.geminiModel, baseUrl: upstreamUrl }),
      ],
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
  chatgptReplies = [];
  claudeReplies = [];
  geminiReplies = [];
  requests = [];
  abortedUpstream = 0;
});

const register = (redirect: string | string[] = CHATGPT_REDIRECT, method = "none") =>
  fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirect].flat(),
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

async function authorize(method = "none", password = PASSWORD, app: App = "ChatGPT") {
  const client: any = await (await register(REDIRECTS[app], method)).json();
  const verifier = randomBytes(32).toString("base64url");
  const params = {
    client_id: client.client_id as string,
    redirect_uri: REDIRECTS[app][0]!,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "st&ate",
    scope: "hub",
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

async function login(method = "none", app: App = "ChatGPT") {
  const { client, verifier, redirect } = await authorize(method, PASSWORD, app);
  const grant: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: client.client_id,
    code: redirect!.searchParams.get("code")!,
    code_verifier: verifier,
    redirect_uri: REDIRECTS[app][0]!,
    resource: config.mcpUrl.href,
    ...(client.client_secret ? { client_secret: client.client_secret } : {}),
  };
  const response = await form("/token", grant);
  assert.equal(response.status, 200);
  return { client, grant, tokens: (await response.json()) as any };
}

const tokenFor: Partial<Record<App, string>> = {};
async function connect(app: App = "ChatGPT") {
  tokenFor[app] ??= (await login("none", app)).tokens.access_token as string;
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${tokenFor[app]}` } },
    }),
  );
  return client;
}

async function call(name: string, args: Record<string, unknown>, app: App = "ChatGPT") {
  const client = await connect(app);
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

test("only the three apps' redirect URIs can register", async () => {
  for (const uri of [
    "https://evil.example/connector/oauth/x",
    "https://chatgpt.com.evil.example/connector/oauth/x",
    "https://chatgpt.com/other",
    "https://chatgpt.com/connector/oauth/../../other",
    "http://chatgpt.com/connector/oauth/x",
    "https://claude.ai/other",
    "https://claude.ai:8443/api/mcp/auth_callback",
    "https://oauth-redirect.googleusercontent.com/r/some-other-project",
    "https://evil.googleusercontent.com/r/user_bound_custom-mcp-1a2b",
  ]) {
    assert.equal(appForRedirect(uri), undefined, uri);
  }
  assert.equal(appForRedirect("https://chatgpt.com/connector_platform_oauth_redirect"), "ChatGPT");
  assert.equal((await register(REDIRECTS.Claude)).status, 201);
  assert.equal((await register(REDIRECTS.Gemini)).status, 201);
  const mixed = [...REDIRECTS.Claude, "https://evil.example/"];
  assert.equal((await register(mixed)).status, 400, "one bad URI rejects the lot");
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
  const basic = (secret: string) =>
    fetch(`${base}/token`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${client.client_id}:${secret}`)}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
    });
  assert.equal((await basic(client.client_secret)).status, 200);
  assert.equal((await basic("nope")).status, 400);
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

test("each app can ask the others but not itself", async () => {
  const askTools = async (app: App) => {
    const client = await connect(app);
    const { tools } = await client.listTools();
    await client.close();
    assert.ok(tools.filter((t) => /^(ask|search|read)_/.test(t.name)).every((t) => t.annotations?.readOnlyHint));
    assert.equal(tools.filter((t) => t.name.includes("share")).length, 5);
    return tools.map((t) => t.name).filter((name) => name.startsWith("ask_"));
  };
  assert.deepEqual(await askTools("ChatGPT"), ["ask_claude", "ask_gemini", "ask_others"]);
  assert.deepEqual(await askTools("Claude"), ["ask_chatgpt", "ask_gemini", "ask_others"]);
  assert.deepEqual(await askTools("Gemini"), ["ask_chatgpt", "ask_claude", "ask_others"]);
});

test("the apps hand work to each other through the shared space", async () => {
  const saved = await call("share", { title: "Launch plan", content: "We launch in Lisbon." }, "Claude");
  const id = Number(/#(\d+)/.exec(saved.texts[0]!)![1]);

  const found = await call("search_shared", { query: "lisbon launching?", saved_by: "Claude" }, "Gemini");
  assert.match(found.texts[0]!, new RegExp(`#${id}: Launch plan \\(Claude`));
  assert.match((await call("search_shared", { saved_by: "Gemini" })).texts[0]!, /Nothing/);

  const read = await call("read_shared", { ids: [id, 9999] }, "ChatGPT");
  assert.match(read.texts[0]!, /last saved by Claude.*version 1[^]*We launch in Lisbon\.[^]*#9999 does not exist/);

  const edit = { id, version: 1, content: "We launch in Porto." };
  assert.equal((await call("update_shared", edit, "Gemini")).isError, false);
  const stale = await call("update_shared", edit, "ChatGPT");
  assert.equal(stale.isError, true);
  assert.match(stale.texts[0]!, /changed by Gemini and is now version 2/);
  assert.match((await call("search_shared", { query: "Lisbon" })).texts[0]!, /Nothing/);

  // Claude passes the item to ChatGPT by ID rather than pasting it.
  chatgptReplies = [chatgptSays("Looks good")];
  const asked = await call("ask_chatgpt", { prompt: "Review it", shared_ids: [id] }, "Claude");
  assert.match(asked.texts[0]!, /^Looks good/);
  assert.match(requests[0]!.body.input, /We launch in Porto\.[^]*Review it$/);
  const missing = await call("ask_chatgpt", { prompt: "x", shared_ids: [9999] }, "Claude");
  assert.equal(missing.isError, true);
  assert.equal(requests.length, 1, "nothing is sent when an item is missing");

  assert.equal((await call("delete_shared", { id })).isError, false);
  assert.equal((await call("read_shared", { ids: [id] })).isError, true);
});

test("search treats operators and punctuation as plain text", () => {
  const s = new SharedStore(":memory:");
  s.add({ title: "Q", content: 'say "NEAR" AND (x OR y)* -z', savedBy: "Claude" });
  assert.equal(s.search({ query: '"NEAR( AND * -', limit: 5 }).length, 1);
  assert.equal(s.search({ query: "()*", limit: 5 }).length, 0);
  assert.equal(s.search({ limit: 5 }).length, 1);
  s.close();
});

test("shared items survive a restart", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hub-"));
  const first = new SharedStore(dir);
  const { id } = first.add({ title: "T", content: "C", savedBy: "Gemini" });
  first.close();
  const second = new SharedStore(dir);
  assert.equal(second.get(id)?.savedBy, "Gemini");
  second.close();
  rmSync(dir, { recursive: true });
});

test("without a disk, simultaneous saves from separate instances are all kept", async () => {
  let saved: { bytes: Uint8Array; etag: string } | undefined;
  let writes = 0;
  const pause = () => new Promise((done) => setTimeout(done, 5));
  const file: RemoteFile = {
    async read(known) {
      await pause();
      return saved && saved.etag === known ? "unchanged" : saved;
    },
    async write(bytes, known) {
      await pause();
      if (saved?.etag !== known) return false;
      saved = { bytes, etag: String(++writes) };
      return true;
    },
  };
  const [a, b, c] = [remoteSpace(file), remoteSpace(file), remoteSpace(file)];
  const add = (title: string) => (s: SharedStore) =>
    s.add({ title, content: `about ${title}`, savedBy: "Claude" });
  const items = await Promise.all([a.write(add("one")), b.write(add("two")), c.write(add("three"))]);
  assert.deepEqual(items.map((i) => i.id).sort(), [1, 2, 3]);
  assert.equal((await a.read((s) => s.search({ limit: 5 }))).length, 3);
  assert.equal((await b.read((s) => s.search({ query: "three", limit: 5 })))[0]!.title, "three");

  assert.equal(await a.write((s) => s.delete(99)), false);
  assert.equal(writes, 3, "nothing is uploaded when nothing changed");
});

test("ask_chatgpt returns sources and doesn't store the response", async () => {
  chatgptReplies = [chatgptSays("Hi", [{ type: "url_citation", url: "https://c.example", title: "C" }])];
  const { texts } = await call("ask_chatgpt", { prompt: "hi", web_search: true }, "Gemini");
  assert.match(texts[0]!, /^Hi\n\nSources:\n- C: https:\/\/c\.example\n\n\[Answered by gpt-6\.2-sol\]$/);
  assert.equal(requests[0]!.url, "/v1/responses");
  assert.equal(requests[0]!.body.store, false);
  assert.deepEqual(requests[0]!.body.reasoning, { effort: "medium" });
  assert.deepEqual(requests[0]!.body.tools, [{ type: "web_search" }]);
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

test("ask_others keeps the good answer when one model fails", async () => {
  claudeReplies = [claudeSays("From Claude")];
  geminiReplies = [{ status: 401, body: { error: { code: 401, message: "secret detail" } } }];
  const { isError, texts } = await call("ask_others", { prompt: "hi" });
  assert.equal(isError, false);
  assert.match(texts[0]!, /# Claude\n\nFrom Claude/);
  assert.match(texts[1]!, /# Gemini \(failed\)\n\nGemini rejected this server's API key/);
});

test("slow models time out promptly and the upstream call is dropped", async () => {
  claudeReplies = [{ hang: true }];
  geminiReplies = [{ hang: true }];
  const started = Date.now();
  const { isError, texts } = await call("ask_others", { prompt: "hi" });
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
      authorization: `Bearer ${tokenFor.ChatGPT}`,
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

test("config allows no API keys but rejects weak secrets and a PUBLIC_URL with a path", () => {
  const good = {
    ANTHROPIC_API_KEY: "a", CONNECTOR_PASSWORD: PASSWORD,
    AUTH_SECRET: "s".repeat(32), PUBLIC_URL: "https://x.example",
  };
  assert.equal(loadConfig({ ...good, PORT: "" }).port, 3000);
  assert.equal(loadConfig({ ...good, ANTHROPIC_API_KEY: "" }).anthropicApiKey, undefined);
  const vercel = {
    ...good, PUBLIC_URL: undefined, VERCEL: "1", VERCEL_PROJECT_PRODUCTION_URL: "hub.vercel.app",
  };
  assert.throws(() => loadConfig(vercel), /Blob store/);
  const deployed = loadConfig({ ...vercel, BLOB_STORE_ID: "store_1" });
  assert.equal(deployed.mcpUrl.href, "https://hub.vercel.app/mcp");
  assert.equal(deployed.useVercelBlob, true);
  assert.throws(() => loadConfig({ ...good, AUTH_SECRET: "short" }), /AUTH_SECRET/);
  assert.throws(() => loadConfig({ ...good, PUBLIC_URL: "https://x.example/mcp" }), /PUBLIC_URL/);
});
