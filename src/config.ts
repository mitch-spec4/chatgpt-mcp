import { z } from "zod";

const optional = z
  .string()
  .trim()
  .optional()
  .transform((value) => value || undefined);

const withDefault = (fallback: string) => optional.transform((value) => value ?? fallback);

const EnvSchema = z.object({
  OPENAI_API_KEY: optional,
  ANTHROPIC_API_KEY: optional,
  GEMINI_API_KEY: optional,
  CONNECTOR_PASSWORD: z.string().min(12, "must be at least 12 characters"),
  AUTH_SECRET: z.string().min(32, "must be at least 32 characters (try: openssl rand -hex 32)"),
  PUBLIC_URL: z.url({ protocol: /^https?$/ }),
  PORT: withDefault("3000").pipe(z.coerce.number<string>().int().min(0).max(65535)),
  CHATGPT_MODEL: withDefault("gpt-6.2-sol"),
  CLAUDE_MODEL: withDefault("claude-opus-5-6"),
  GEMINI_MODEL: withDefault("gemini-4-carbon"),
  MODEL_TIMEOUT_MS: withDefault("120000").pipe(z.coerce.number<string>().int().positive()),
  ALLOWED_REDIRECT_URIS: withDefault(""),
  DATA_DIR: withDefault("./data"),
  // Vercel sets the rest.
  VERCEL: optional,
  BLOB_STORE_ID: optional,
  BLOB_READ_WRITE_TOKEN: optional,
});

export interface Config {
  openaiApiKey?: string;
  anthropicApiKey?: string;
  geminiApiKey?: string;
  password: string;
  authSecret: string;
  /** Origin of this server as clients see it. */
  publicUrl: URL;
  /** The MCP endpoint, which is also the OAuth resource identifier. */
  mcpUrl: URL;
  port: number;
  chatgptModel: string;
  claudeModel: string;
  geminiModel: string;
  modelTimeoutMs: number;
  allowedRedirectUris: string[];
  dataDir: string;
  /** Keep the shared space in Vercel Blob instead of dataDir. */
  useVercelBlob: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = EnvSchema.safeParse({
    ...env,
    PUBLIC_URL:
      env.PUBLIC_URL ||
      (env.VERCEL_PROJECT_PRODUCTION_URL && `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`),
  });
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${problems.join("\n")}`);
  }
  const e = parsed.data;
  const publicUrl = new URL(e.PUBLIC_URL);
  if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
    throw new Error("Invalid configuration:\n  PUBLIC_URL: must be an origin only, without /mcp");
  }
  const useVercelBlob = Boolean(e.BLOB_STORE_ID || e.BLOB_READ_WRITE_TOKEN);
  if (e.VERCEL && !useVercelBlob) {
    // Vercel has no lasting disk, so shared items would silently disappear.
    throw new Error("Invalid configuration:\n  Connect a private Blob store to this Vercel project");
  }
  return {
    openaiApiKey: e.OPENAI_API_KEY,
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    geminiApiKey: e.GEMINI_API_KEY,
    password: e.CONNECTOR_PASSWORD,
    authSecret: e.AUTH_SECRET,
    publicUrl,
    mcpUrl: new URL("/mcp", publicUrl),
    port: e.PORT,
    chatgptModel: e.CHATGPT_MODEL,
    claudeModel: e.CLAUDE_MODEL,
    geminiModel: e.GEMINI_MODEL,
    modelTimeoutMs: e.MODEL_TIMEOUT_MS,
    allowedRedirectUris: e.ALLOWED_REDIRECT_URIS.split(",").map((s) => s.trim()).filter(Boolean),
    dataDir: e.DATA_DIR,
    useVercelBlob,
  };
}
