# chatgpt-mcp

One server that connects ChatGPT, Claude and Gemini. Add it to all three apps and each one can ask
the others questions, and read what the others have saved.

## What each app can do

**Ask the others**

| Tool | What it does |
| --- | --- |
| `ask_chatgpt`, `ask_claude`, `ask_gemini` | Ask one AI. An app doesn't see the tool for asking itself |
| `ask_others` | Ask both of the others at once |

**Share through one common space**

| Tool | What it does |
| --- | --- |
| `share` | Save text for all the apps |
| `search_shared` | Find items by words or by the app that saved them |
| `read_shared` | Get the full text |
| `update_shared` | Replace an item. Refused if another app changed it first |
| `delete_shared` | Delete an item for good |

For example, tell Claude "save this plan to the shared space", then ask Gemini to "get Claude's
launch plan and check the numbers", then ask ChatGPT to "have Claude review Gemini's version".

### What it can't do

- **Read your chats in the other apps.** None of the three offers a way to do that. The apps only
  see what one of them saved with `share`.
- **Ask the AI you were just chatting with.** The ask tools start a fresh conversation through the
  API. It doesn't know your chats or memories, so include what it needs or point it to shared items.
- **Share files or images.** Shared items are text.

## Run it free on Vercel

This is the always-on option. It fits Vercel's free Hobby plan, which is for personal,
non-commercial use, and needs no payment card.

1. Import this repository as a Vercel project with the **Express** framework preset.
2. Under **Storage**, create a **private** Blob store and connect it to the project. Shared items
   are kept there, because Vercel has no lasting disk.
3. Add these environment variables for **Production**: `CONNECTOR_PASSWORD` (12 or more characters)
   and `AUTH_SECRET` (`openssl rand -hex 32`). API keys are optional.
4. Redeploy, then [connect the apps](#connect-the-apps) to
   `https://<your-project>.vercel.app/mcp`. `PUBLIC_URL` is worked out for you.

Environment variable changes only take effect after a redeploy.

The free Blob allowance includes 2,000 saves a month. If you pass a limit, Vercel blocks the shared
space for 30 days instead of charging you. Each save rewrites the whole database, so this setup is
meant for one person's notes.

## Run it free on GitHub

GitHub Codespaces can run the hub at no cost and without a payment card.

1. [Create the codespace](https://codespaces.new/mitch-spec4/chatgpt-mcp?quickstart=1). It installs
   and starts the hub, then prints your server URL in the terminal.
2. If it says one step is left, open the **Ports** tab, right-click port 3000 and choose
   **Port Visibility → Public**. Public means the apps can reach it. They still need your password.
3. Find your password in `.env`, on the `CONNECTOR_PASSWORD` line.
4. [Connect the apps](#connect-the-apps).

**It only works while the codespace is running.** This is a free workspace, not a full-time server:

- It stops after 30 minutes idle, or up to 4 hours if you raise
  [the timeout](https://github.com/settings/codespaces). Requests from the apps may not count as
  activity. No run lasts more than 12 hours.
- To start it again, reopen it from <https://github.com/codespaces>. The URL and password stay the
  same, but the port goes back to private, so repeat step 2.
- A free account gets 120 core-hours a month, which is 60 hours on this 2-core machine. With no
  payment method on file, GitHub blocks further use at the limit instead of charging you.
- **GitHub deletes a stopped codespace after 30 days, along with your shared items.** To prevent
  that, open its **…** menu on <https://github.com/codespaces> and turn on **Keep codespace**.

Sharing is free. For the ask tools, Gemini has a free tier: add `GEMINI_API_KEY` and
`GEMINI_MODEL=gemini-helium` to `.env`, then restart the hub with Ctrl+C and
`bash scripts/codespace.sh`. Asking ChatGPT or Claude needs a paid API key. Never commit `.env`.

## Run it anywhere else

You need Node 22.13 or later.

```bash
npm install
cp .env.example .env   # then fill it in
npm run dev
```

API keys are optional. Each one lets the other apps ask that AI, and sharing works without any:

- ChatGPT: <https://platform.openai.com/api-keys>
- Claude: <https://platform.claude.com/settings/keys>
- Gemini: <https://aistudio.google.com/apikey>. The default model, `gemini-4-carbon`, needs a paid
  key. On the free tier, set `GEMINI_MODEL=gemini-helium`; web search isn't available there.

API usage is billed to these keys, separately from any ChatGPT, Claude or Gemini subscription.

## Make it reachable

The apps need a public HTTPS address. Set `PUBLIC_URL` to that address, without `/mcp`, and restart.

**To try it out**, run a tunnel to your machine and use the address it prints:

```bash
cloudflared tunnel --url http://localhost:3000
```

**To keep it running**, deploy the `Dockerfile` to a container host and set the variables from
`.env.example` there.

- **Attach a persistent volume at `/data`.** Without one, shared items are lost on every redeploy.
  The container runs as the user `node`, which must be able to write there.
- Run a single instance, since the shared space is one SQLite file.
- The server expects exactly one HTTPS proxy in front of it, which is what most hosts provide. Its
  health check is `/health`.

## Connect the apps

The server URL is `https://your-address/mcp` everywhere. Leave any client ID and secret empty, and
enter your `CONNECTOR_PASSWORD` when the login page opens. Menu names change, so they may differ
slightly from these.

- **ChatGPT** (web): **Plugins → + → Add custom MCP server**, choose **OAuth**, select **Create as a
  plugin**, then install it.
- **Claude** (web or desktop): **Settings → Connectors → Add custom connector**.
- **Gemini** (web): [gemini.google.com/customize/connectors](https://gemini.google.com/customize/connectors)
  → **+ Custom**. Google is still rolling this out. It has been reported to need a personal account
  with History on, an adult user, and English in the US.

In ChatGPT and Gemini, type `@` in a chat to pick it. The apps may ask you to confirm before saving
or changing something.

## Security

- Every request needs a login token. Without one, anyone who found the URL could read your shared
  items and spend your API credit.
- Every connected app can read, change and delete everything in the shared space.
- Login codes are only sent to the three apps' own callback addresses. To allow another client, add
  its exact callback to `ALLOWED_REDIRECT_URIS`.
- Only enter your password if you just started connecting an app yourself.
- Access tokens last an hour and refresh tokens 90 days. They can't be revoked one by one: change
  `AUTH_SECRET` to sign every app out. Changing only the password doesn't end existing logins.
- Shared items are stored in `DATA_DIR`, or in your private Blob store on Vercel. The hub doesn't
  encrypt them itself. The log has model names, timings and errors, not
  prompts or answers. What you ask an AI goes to that company under its API terms.

## Troubleshooting

- **Answers time out:** use lower effort, or raise `MODEL_TIMEOUT_MS`. Each app may have its own
  limit that this setting can't change.
- **Login fails after moving the server:** `PUBLIC_URL` is part of every token, so remove the
  connector in each app and add it again.

## Develop

```bash
npm test            # runs against fake model APIs, no keys needed
npm run typecheck
npm run build && npm start
```
