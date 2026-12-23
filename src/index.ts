import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createClaude } from "./providers/claude.js";
import { createGemini } from "./providers/gemini.js";

function readConfig() {
  try {
    return loadConfig(process.env);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

const config = readConfig();
const claude = config.anthropicApiKey
  ? createClaude({ apiKey: config.anthropicApiKey, model: config.claudeModel })
  : undefined;
const gemini = config.geminiApiKey
  ? createGemini({ apiKey: config.geminiApiKey, model: config.geminiModel })
  : undefined;

const server = createApp(config, { claude, gemini }).listen(config.port, (error) => {
  if (error) throw error;
  console.log(`Listening on port ${config.port}. ChatGPT server URL: ${config.mcpUrl.href}`);
  console.log(`Claude: ${claude ? config.claudeModel : "off (no ANTHROPIC_API_KEY)"}`);
  console.log(`Gemini: ${gemini ? config.geminiModel : "off (no GEMINI_API_KEY)"}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
