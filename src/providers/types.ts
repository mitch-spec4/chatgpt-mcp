export const EFFORTS = ["low", "medium", "high"] as const;

export interface Question {
  prompt: string;
  effort: (typeof EFFORTS)[number];
  webSearch: boolean;
  signal: AbortSignal;
}

export interface Answer {
  text: string;
  /** The model that actually answered, which can differ from the one configured. */
  model: string;
  sources: { title: string; url: string }[];
  /** Set when the answer stopped before the model was finished. */
  truncated: boolean;
}

export interface Provider {
  name: string;
  ask(question: Question): Promise<Answer>;
}

/** An error whose message is written for the person using ChatGPT. */
export class ProviderError extends Error {}

export const MAX_OUTPUT_TOKENS = 32_000;

export function describeStatus(name: string, status: number | undefined, message: string): string {
  switch (status) {
    case 401:
    case 403:
      return `${name} rejected this server's API key or its access to the model.`;
    case 404:
      return `${name} does not recognise the configured model.`;
    case 429:
      return `${name} is rate limiting this server, or its quota is used up. Try again later.`;
    default:
      return status !== undefined && status >= 500
        ? `${name} is temporarily unavailable (HTTP ${status}). Try again shortly.`
        : `${name} request failed: ${message}`;
  }
}

export function uniqueSources(sources: Answer["sources"]): Answer["sources"] {
  return [...new Map(sources.map((source) => [source.url, source])).values()];
}
