# chatgpt-mcp

A remote MCP server that lets ChatGPT ask Claude and Gemini questions.

| Tool | What it does |
| --- | --- |
| `ask_claude` | Sends a question to Claude |
| `ask_gemini` | Sends a question to Gemini |
| `ask_both` | Asks both at once and returns the answers side by side |

Each tool takes a `prompt`, an `effort` (`low`, `medium`, `high`) and `web_search` (on or off).
Calls are independent: the models see only the prompt, not your ChatGPT conversation.

## Set up

You need Node 22 or later and at least one API key:

- Claude: <https://platform.claude.com/settings/keys>
- Gemini: <https://aistudio.google.com/apikey>. The default model, `gemini-4-carbon`, needs a paid
  key. On the free tier, set `GEMINI_MODEL=gemini-helium`; web search isn't available there.

API usage is billed to these keys, separately from any ChatGPT, Claude or Gemini subscription.

```bash
npm install
cp .env.example .env   # then fill it in
npm run dev
```

If a key is missing, that model's tools are hidden. `.env.example` describes every setting.

## Make it reachable

ChatGPT needs a public HTTPS address. Set `PUBLIC_URL` to that address, without `/mcp`, and restart.

**To try it out**, run a tunnel to your machine and use the address it prints:

```bash
cloudflared tunnel --url http://localhost:3000
```

**To keep it running**, deploy the `Dockerfile` to any container host and set the variables from
`.env.example` there. The server stores nothing on disk and has a health check at `/health`. It
expects exactly one HTTPS proxy in front of it, which is what most hosts provide.

## Connect ChatGPT

1. In ChatGPT on the web, open **Plugins**, select **+**, then **Add custom MCP server**.
2. Enter a name and the server URL: `https://your-address/mcp`.
3. Choose **OAuth** and leave the client ID and secret empty. ChatGPT registers itself.
4. Select **Create as a plugin**, then install it.
5. When the login page opens, enter your `CONNECTOR_PASSWORD`.

Then type `@` in a chat, pick the plugin, and ask something like "Ask both models to review this
plan, and tell me where they disagree."

## Security

- Every MCP request needs a login token. Without one, anyone who found the URL could spend your API
  credit.
- Login codes are only ever sent to ChatGPT's own callback addresses. To allow another client, add
  its exact callback to `ALLOWED_REDIRECT_URIS`.
- Access tokens last an hour and refresh tokens 90 days. They can't be revoked one by one: change
  `AUTH_SECRET` to sign everyone out. Changing only the password doesn't end existing logins.
- The server logs model names, timings and errors, not prompts or answers. Prompts do go to
  Anthropic and Google under their API terms.

## Troubleshooting

- **Answers time out:** use lower effort, or raise `MODEL_TIMEOUT_MS`. ChatGPT may have its own
  limit that this setting can't change.
- **Login fails after moving the server:** `PUBLIC_URL` is part of every token, so remove the plugin
  in ChatGPT and add it again.

## Develop

```bash
npm test            # runs against fake model APIs, no keys needed
npm run typecheck
npm run build && npm start
```
