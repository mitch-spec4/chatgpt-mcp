#!/usr/bin/env bash
# Runs the hub inside a GitHub Codespace and prints what to paste into each app.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -z "${CODESPACE_NAME:-}" ]]; then
  echo "This script is for GitHub Codespaces. Elsewhere, use: npm run dev" >&2
  exit 1
fi

# First run: make up the secrets. .env is ignored by git, so they stay in this codespace.
if [[ ! -f .env ]]; then
  password="$(openssl rand -hex 10)"
  secret="$(openssl rand -hex 32)"
  (
    umask 077
    sed -e "s/^CONNECTOR_PASSWORD=.*/CONNECTOR_PASSWORD=$password/" \
      -e "s/^AUTH_SECRET=.*/AUTH_SECRET=$secret/" \
      -e "/^PUBLIC_URL=/d" -e "/^PORT=/d" .env.example > .env
  )
fi

export PORT=3000
export PUBLIC_URL="https://${CODESPACE_NAME}-${PORT}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"

healthy() { curl -fsS --max-time 5 "$1/health" 2>/dev/null | grep -q '"status":"ok"'; }

server=""
if healthy "http://localhost:$PORT"; then
  echo "The hub is already running."
else
  npm run --silent build
  node --disable-warning=ExperimentalWarning --env-file=.env dist/index.js &
  server=$!
  trap 'kill "$server" 2>/dev/null || true' EXIT
  for _ in {1..20}; do
    healthy "http://localhost:$PORT" && break
    kill -0 "$server" 2>/dev/null || { echo "The hub did not start. See the error above." >&2; exit 1; }
    sleep 0.5
  done
fi

# GitHub makes the port private again on every restart, and its built-in token often
# isn't allowed to change that, so check from outside instead of trusting the command.
public=no
for _ in {1..3}; do
  gh codespace ports visibility "$PORT:public" -c "$CODESPACE_NAME" >/dev/null 2>&1 || true
  if healthy "$PUBLIC_URL"; then public=yes; break; fi
  sleep 2
done

cat <<INFO

  ------------------------------------------------------------
  Server URL:  $PUBLIC_URL/mcp
  Password:    the CONNECTOR_PASSWORD line in the .env file
  ------------------------------------------------------------
INFO
if [[ $public == yes ]]; then
  echo "  Ready. ChatGPT, Claude and Gemini can reach it while this codespace is running."
else
  cat <<'INFO'
  ONE STEP LEFT: the apps can't reach it yet.
  Open the PORTS tab, right-click port 3000, then Port Visibility > Public.
  You need to do this each time the codespace restarts.
INFO
fi
echo

if [[ -n "$server" ]]; then wait "$server"; fi
