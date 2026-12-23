import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type Answer, EFFORTS, type Provider, ProviderError } from "./providers/types.js";

const MAX_PROMPT_CHARS = 400_000;

const inputSchema = {
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(MAX_PROMPT_CHARS)
    .describe(
      "The complete, self-contained question. The model sees nothing else from this conversation, so include all relevant background, code, or text, and any earlier answers being followed up on.",
    ),
  effort: z
    .enum(EFFORTS)
    .default("medium")
    .describe("How hard the model should think. Use low for quick replies and high only for hard problems, since it is slower."),
  web_search: z
    .boolean()
    .default(false)
    .describe("Let the model search the web. Use when the answer depends on current information."),
};
type ToolInput = z.infer<z.ZodObject<typeof inputSchema>>;

const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  // Prompts leave this server for a third-party model, and possibly the web.
  openWorldHint: true,
};

function formatAnswer(answer: Answer): string {
  const parts = [answer.text || "(The model returned no text.)"];
  if (answer.truncated) parts.push("[This answer was cut off before the model finished.]");
  if (answer.sources.length > 0) {
    parts.push(`Sources:\n${answer.sources.map((s) => `- ${s.title}: ${s.url}`).join("\n")}`);
  }
  parts.push(`[Answered by ${answer.model}]`);
  return parts.join("\n\n");
}

async function askProvider(
  provider: Provider,
  input: ToolInput,
  timeoutMs: number,
  cancelled: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
  // A plain abort, not AbortSignal.timeout(): the Gemini SDK treats a TimeoutError
  // as a network timeout and retries instead of stopping.
  const controller = new AbortController();
  const abort = () => controller.abort();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort();
  }, timeoutMs);
  cancelled.addEventListener("abort", abort, { once: true });
  if (cancelled.aborted) abort();
  const started = Date.now();
  // Prompts and answers are deliberately never logged.
  const log = (outcome: string) =>
    console.log(`${provider.name} effort=${input.effort} ${outcome} ${Date.now() - started}ms`);
  try {
    const answer = await provider.ask({
      prompt: input.prompt,
      effort: input.effort,
      webSearch: input.web_search,
      signal: controller.signal,
    });
    log("ok");
    return { ok: true, text: formatAnswer(answer) };
  } catch (error) {
    if (timedOut) {
      log("timeout");
      return {
        ok: false,
        text: `${provider.name} took longer than ${Math.round(timeoutMs / 1000)} seconds. Try lower effort or a smaller question.`,
      };
    }
    if (cancelled.aborted) {
      log("cancelled");
      return { ok: false, text: "The request was cancelled." };
    }
    log("error");
    // SDK errors carry whole requests and responses, so log only their messages.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
    console.error(`  ${error}${cause ? ` (cause: ${cause})` : ""}`);
    return {
      ok: false,
      text:
        error instanceof ProviderError
          ? error.message
          : `${provider.name} failed unexpectedly. The server log has details.`,
    };
  } finally {
    clearTimeout(timer);
    cancelled.removeEventListener("abort", abort);
  }
}

export function createMcpServer(options: {
  claude?: Provider;
  gemini?: Provider;
  timeoutMs: number;
}): McpServer {
  const { claude, gemini, timeoutMs } = options;
  const server = new McpServer({ name: "claude-and-gemini", version: "0.1.0" });

  const registerSingle = (toolName: string, provider: Provider, maker: string) =>
    server.registerTool(
      toolName,
      {
        title: `Ask ${provider.name}`,
        description: `Use this when the user wants ${maker}'s ${provider.name} to answer, review, or give a second opinion. Returns ${provider.name}'s reply; attribute it to ${provider.name} when presenting it.`,
        inputSchema,
        annotations,
      },
      async (input, { signal }): Promise<CallToolResult> => {
        const { ok, text } = await askProvider(provider, input, timeoutMs, signal);
        return { content: [{ type: "text", text }], isError: !ok };
      },
    );

  if (claude) registerSingle("ask_claude", claude, "Anthropic");
  if (gemini) registerSingle("ask_gemini", gemini, "Google");

  if (claude && gemini) {
    server.registerTool(
      "ask_both",
      {
        title: "Ask Claude and Gemini",
        description:
          "Use this when the user wants to compare Claude and Gemini or get several opinions on one question. Asks both at the same time and returns each reply separately. Point out where they disagree.",
        inputSchema,
        annotations,
      },
      async (input, { signal }): Promise<CallToolResult> => {
        const providers = [claude, gemini];
        const results = await Promise.all(
          providers.map((provider) => askProvider(provider, input, timeoutMs, signal)),
        );
        return {
          content: results.map(({ ok, text }, i) => ({
            type: "text",
            text: `# ${providers[i]!.name}${ok ? "" : " (failed)"}\n\n${text}`,
          })),
          // One good answer is still useful, so only fail when there are none.
          isError: results.every(({ ok }) => !ok),
        };
      },
    );
  }

  return server;
}
