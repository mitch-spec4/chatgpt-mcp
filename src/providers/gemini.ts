import { GoogleGenAI } from "@google/genai";
import {
  type Answer,
  describeStatus,
  MAX_OUTPUT_TOKENS,
  type Provider,
  ProviderError,
  type Question,
  uniqueSources,
} from "./types.js";

export function createGemini(options: {
  apiKey: string;
  model: string;
  baseUrl?: string;
}): Provider {
  const client = new GoogleGenAI({
    apiKey: options.apiKey,
    httpOptions: options.baseUrl ? { baseUrl: options.baseUrl } : undefined,
  });

  async function ask({ prompt, effort, webSearch, signal }: Question): Promise<Answer> {
    const interaction = await client.interactions.create(
      {
        model: options.model,
        input: prompt,
        generation_config: { max_output_tokens: MAX_OUTPUT_TOKENS, thinking_level: effort },
        tools: webSearch ? [{ type: "google_search" }] : undefined,
        store: false,
      },
      { signal },
    );

    const text = interaction.output_text?.trim() ?? "";
    if (interaction.status !== "completed" && interaction.status !== "incomplete") {
      throw new ProviderError(`Gemini did not finish answering (status: ${interaction.status}).`);
    }
    const annotations = (interaction.steps ?? [])
      .filter((step) => step.type === "model_output")
      .flatMap((step) => step.content ?? [])
      .filter((part) => part.type === "text")
      .flatMap((part) => part.annotations ?? []);
    return {
      text,
      model: interaction.model ?? options.model,
      sources: uniqueSources(
        annotations.flatMap((a) =>
          a.type === "url_citation" && a.url ? [{ title: a.title ?? a.url, url: a.url }] : [],
        ),
      ),
      truncated: interaction.status === "incomplete",
    };
  }

  return {
    name: "Gemini",
    async ask(question) {
      try {
        return await ask(question);
      } catch (error) {
        if (error instanceof ProviderError || question.signal.aborted) throw error;
        // The Interactions API throws classes the SDK doesn't export, so go by shape.
        if (error instanceof Error && "status" in error && typeof error.status === "number") {
          throw new ProviderError(describeStatus("Gemini", error.status, error.message), {
            cause: error,
          });
        }
        if (error instanceof Error && /^APIConnection/.test(error.constructor.name)) {
          throw new ProviderError("Could not reach Gemini. Try again shortly.", { cause: error });
        }
        throw error;
      }
    },
  };
}
