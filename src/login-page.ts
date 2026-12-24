const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function loginPage(options: {
  app: string;
  redirectHost: string;
  failed: boolean;
  fields: Record<string, string | undefined>;
}): string {
  const hidden = Object.entries(options.fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
    .join("\n      ");
  const client = escapeHtml(options.app);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect to your AI hub</title>
  <style>
    :root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
    body { display: grid; place-items: center; min-height: 100vh; margin: 0; }
    main { width: min(22rem, calc(100vw - 3rem)); }
    h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
    label { display: block; font-weight: 600; margin: 1.5rem 0 .25rem; }
    input[type=password], button { box-sizing: border-box; width: 100%; padding: .65rem .75rem; font: inherit; border-radius: .5rem; border: 1px solid GrayText; }
    button { margin-top: 1rem; border: 0; background: #1f5fbf; color: #fff; font-weight: 600; cursor: pointer; }
    .error { color: light-dark(#b00020, #ff8a94); }
  </style>
</head>
<body>
  <main>
    <h1>Connect to your AI hub</h1>
    <p><strong>${client}</strong> (${escapeHtml(options.redirectHost)}) wants to read and change everything in your shared space, and ask the other AIs questions using your API keys.</p>
    <p>Only continue if you just started connecting ${client} yourself.</p>
    <form method="post" action="/authorize">
      ${hidden}
      <label for="password">Connector password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus${options.failed ? ' aria-invalid="true" aria-describedby="error"' : ""}>
      ${options.failed ? '<p class="error" id="error" role="alert">That password is not correct.</p>' : ""}
      <button type="submit">Connect</button>
    </form>
  </main>
</body>
</html>
`;
}
