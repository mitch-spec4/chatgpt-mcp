import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createChatGPT } from "./providers/chatgpt.js";
import { createClaude } from "./providers/claude.js";
import { createGemini } from "./providers/gemini.js";
import type { Provider } from "./providers/types.js";
import { localSpace, remoteSpace, vercelBlobFile } from "./space.js";
import { SharedStore } from "./store.js";

function orExit<T>(start: () => T, hint = ""): T {
  try {
    return start();
  } catch (error) {
    console.error(`${hint}${(error as Error).message}`);
    process.exit(1);
  }
}

const config = orExit(() => loadConfig(process.env));
const space = orExit(
  () =>
    config.useVercelBlob
      ? remoteSpace(vercelBlobFile())
      : localSpace(new SharedStore(config.dataDir)),
  `Could not open the shared space. Check that DATA_DIR (${config.dataDir}) is writable: `,
);

const providers: Provider[] = [];
if (config.openaiApiKey) {
  providers.push(createChatGPT({ apiKey: config.openaiApiKey, model: config.chatgptModel }));
}
if (config.anthropicApiKey) {
  providers.push(createClaude({ apiKey: config.anthropicApiKey, model: config.claudeModel }));
}
if (config.geminiApiKey) {
  providers.push(createGemini({ apiKey: config.geminiApiKey, model: config.geminiModel }));
}

const server = createApp(config, { providers, space }).listen(config.port, (error) => {
  if (error) throw error;
  const askable = providers.map(({ name }) => name).join(", ") || "none, no API keys are set";
  console.log(`Listening on port ${config.port}. Server URL for the apps: ${config.mcpUrl.href}`);
  console.log(`AIs that can be asked: ${askable}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => {
      space.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
