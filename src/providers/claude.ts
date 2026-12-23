import Anthropic from "@anthropic-ai/sdk";
import {
  type Answer,
  describeStatus,
  MAX_OUTPUT_TOKENS,
  type Provider,
  ProviderError,
  type Question,
  uniqueSources,
} from "./types.js";

/** Long web searches can pause and need resuming; this bounds how often. */
const MAX_RESUMES = 4;

export function createClaude(options: {
  apiKey: string;
  model: string;
  baseURL?: string;
}): Provider {
  const client = new Anthropic({ apiKey: options.apiKey, baseURL: options.baseURL });

  async function ask({ prompt, effort, webSearch, signal }: Question): Promise<Answer> {
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
    const content: Anthropic.Beta.BetaContentBlock[] = [];

    for (let resumes = 0; ; resumes++) {
      const message = await client.beta.messages
        .stream(
          {
            model: options.model,
            max_tokens: MAX_OUTPUT_TOKENS,
            output_config: { effort },
            messages,
            tools: webSearch
              ? [{ type: "web_search_20260318", name: "web_search", max_uses: 5 }]
              : undefined,
            // If a safety classifier declines, retry on the model Anthropic recommends.
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          },
          { signal },
        )
        .finalMessage();

      if (message.stop_reason === "refusal") {
        throw new ProviderError("Claude declined to answer this request.");
      }
      content.push(...message.content);
      if (message.stop_reason === "pause_turn" && resumes < MAX_RESUMES) {
        messages.push({ role: "assistant", content: message.content });
        continue;
      }

      const textBlocks = content.filter((block) => block.type === "text");
      return {
        text: textBlocks.map((block) => block.text).join("").trim(),
        model: message.model,
        sources: uniqueSources(
          textBlocks
            .flatMap((block) => block.citations ?? [])
            .filter((citation) => citation.type === "web_search_result_location")
            .map(({ title, url }) => ({ title: title ?? url, url })),
        ),
        truncated: message.stop_reason !== "end_turn",
      };
    }
  }

  return {
    name: "Claude",
    async ask(question) {
      try {
        return await ask(question);
      } catch (error) {
        if (error instanceof Anthropic.APIUserAbortError) throw error;
        if (error instanceof Anthropic.APIConnectionError) {
          throw new ProviderError("Could not reach Claude. Try again shortly.", { cause: error });
        }
        if (error instanceof Anthropic.APIError) {
          throw new ProviderError(describeStatus("Claude", error.status, error.message), {
            cause: error,
          });
        }
        throw error;
      }
    },
  };
}
