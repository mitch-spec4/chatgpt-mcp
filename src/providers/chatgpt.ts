import OpenAI from "openai";
import {
  type Answer,
  describeStatus,
  MAX_OUTPUT_TOKENS,
  type Provider,
  ProviderError,
  type Question,
  uniqueSources,
} from "./types.js";

export function createChatGPT(options: {
  apiKey: string;
  model: string;
  baseURL?: string;
}): Provider {
  const client = new OpenAI({ apiKey: options.apiKey, baseURL: options.baseURL });

  async function ask({ prompt, effort, webSearch, signal }: Question): Promise<Answer> {
    const response = await client.responses.create(
      {
        model: options.model,
        input: prompt,
        reasoning: { effort },
        max_output_tokens: MAX_OUTPUT_TOKENS,
        tools: webSearch ? [{ type: "web_search" }] : undefined,
        store: false,
      },
      { signal },
    );
    if (response.status !== "completed" && response.status !== "incomplete") {
      throw new ProviderError(`ChatGPT did not finish answering (status: ${response.status}).`);
    }
    const parts = response.output
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content);
    const text = parts.map((part) => (part.type === "output_text" ? part.text : "")).join("").trim();
    if (!text && parts.some((part) => part.type === "refusal")) {
      throw new ProviderError("ChatGPT declined to answer this request.");
    }
    return {
      text,
      model: response.model,
      sources: uniqueSources(
        parts
          .flatMap((part) => (part.type === "output_text" ? part.annotations : []))
          .filter((annotation) => annotation.type === "url_citation")
          .map(({ title, url }) => ({ title: title || url, url })),
      ),
      truncated: response.status === "incomplete",
    };
  }

  return {
    name: "ChatGPT",
    async ask(question) {
      try {
        return await ask(question);
      } catch (error) {
        if (error instanceof OpenAI.APIUserAbortError) throw error;
        if (error instanceof OpenAI.APIConnectionError) {
          throw new ProviderError("Could not reach ChatGPT. Try again shortly.", { cause: error });
        }
        if (error instanceof OpenAI.APIError) {
          throw new ProviderError(describeStatus("ChatGPT", error.status, error.message), {
            cause: error,
          });
        }
        throw error;
      }
    },
  };
}
