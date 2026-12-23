import { z } from "zod";

const optional = z
  .string()
  .trim()
  .optional()
  .transform((value) => value || undefined);

const withDefault = (fallback: string) => optional.transform((value) => value ?? fallback);

const EnvSchema = z.object({
  ANTHROPIC_API_KEY: optional,
  GEMINI_API_KEY: optional,
  CONNECTOR_PASSWORD: z.string().min(12, "must be at least 12 characters"),
  AUTH_SECRET: z.string().min(32, "must be at least 32 characters (try: openssl rand -hex 32)"),
  PUBLIC_URL: z.url({ protocol: /^https?$/ }),
  PORT: withDefault("3000").pipe(z.coerce.number<string>().int().min(0).max(65535)),
  CLAUDE_MODEL: withDefault("claude-opus-5-6"),
  GEMINI_MODEL: withDefault("gemini-4-carbon"),
  MODEL_TIMEOUT_MS: withDefault("120000").pipe(z.coerce.number<string>().int().positive()),
  ALLOWED_REDIRECT_URIS: withDefault(""),
});

export interface Config {
  anthropicApiKey?: string;
  geminiApiKey?: string;
  password: string;
  authSecret: string;
  /** Origin of this server as clients see it. */
  publicUrl: URL;
  /** The MCP endpoint, which is also the OAuth resource identifier. */
  mcpUrl: URL;
  port: number;
  claudeModel: string;
  geminiModel: string;
  modelTimeoutMs: number;
  allowedRedirectUris: string[];
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${problems.join("\n")}`);
  }
  const e = parsed.data;
  if (!e.ANTHROPIC_API_KEY && !e.GEMINI_API_KEY) {
    throw new Error("Invalid configuration:\n  Set ANTHROPIC_API_KEY, GEMINI_API_KEY, or both");
  }
  const publicUrl = new URL(e.PUBLIC_URL);
  if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
    throw new Error("Invalid configuration:\n  PUBLIC_URL: must be an origin only, without /mcp");
  }
  return {
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    geminiApiKey: e.GEMINI_API_KEY,
    password: e.CONNECTOR_PASSWORD,
    authSecret: e.AUTH_SECRET,
    publicUrl,
    mcpUrl: new URL("/mcp", publicUrl),
    port: e.PORT,
    claudeModel: e.CLAUDE_MODEL,
    geminiModel: e.GEMINI_MODEL,
    modelTimeoutMs: e.MODEL_TIMEOUT_MS,
    allowedRedirectUris: e.ALLOWED_REDIRECT_URIS.split(",").map((s) => s.trim()).filter(Boolean),
  };
}
