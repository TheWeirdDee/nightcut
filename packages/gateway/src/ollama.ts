import {
  GatewayError,
  asRecord,
  gatewayRequest,
  numberOrNull,
  stringOrNull,
  type FetchLike,
} from "./http.ts";

/**
 * Ollama through the Sprites gateway (native `/api/*` routes).
 *
 * Documented behaviour this client depends on:
 * - native chat streams by default, but the gateway buffers provider responses,
 *   so `stream: false` is always sent and a single JSON body is expected;
 * - the gateway injects the bearer token, so no Authorization header is sent;
 * - Ollama Cloud does not honour a JSON schema for structured output, so
 *   `chatJson` parses the model's text and the caller validates it locally.
 */

export type OllamaMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: string[];
};

export type OllamaChatOptions = {
  temperature?: number;
  seed?: number;
  num_predict?: number;
  top_p?: number;
};

export type OllamaChatInput = {
  model: string;
  messages: OllamaMessage[];
  options?: OllamaChatOptions;
};

export type OllamaModel = {
  name: string;
  model: string;
  digest: string | null;
};

export type OllamaChatResult = {
  model: string;
  content: string;
  done: boolean;
  doneReason: string | null;
  /** Ollama reports nanoseconds; this is the converted value. */
  totalDurationMs: number | null;
  evalCount: number | null;
  raw: unknown;
};

export type OllamaClientConfig = {
  /** Connection `gateway_base_url` from /v1/gateway/list. */
  baseUrl: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
};

/** Model text did not contain the JSON object the prompt asked for. */
export class ModelOutputError extends Error {
  readonly output: string;

  constructor(message: string, output: string) {
    super(message);
    this.name = "ModelOutputError";
    this.output = output;
  }
}

/**
 * Extracts one JSON object from model output, tolerating a ```json fence or
 * surrounding prose. Throws `ModelOutputError` when no object is present or it
 * is not valid JSON — this is the local validation Ollama Cloud requires.
 */
export const extractJsonObject = (output: string): unknown => {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(output);
  const candidate = (fenced?.[1] ?? output).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new ModelOutputError("Model output contains no JSON object.", output);
  }
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (error) {
    throw new ModelOutputError(
      `Model output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      output,
    );
  }
};

const parseChat = (json: unknown): OllamaChatResult => {
  const record = asRecord(json);
  const message = asRecord(record?.message);
  const content = message?.content;
  if (typeof content !== "string") {
    throw new GatewayError({
      message: "Ollama chat response has no message.content string.",
      provider: "ollama",
      path: "/api/chat",
      status: 200,
      bodyText: JSON.stringify(json).slice(0, 4000),
    });
  }
  const totalDurationNs = numberOrNull(record?.total_duration);
  return {
    model: stringOrNull(record?.model) ?? "",
    content,
    done: record?.done === true,
    doneReason: stringOrNull(record?.done_reason),
    totalDurationMs: totalDurationNs === null ? null : Math.round(totalDurationNs / 1e6),
    evalCount: numberOrNull(record?.eval_count),
    raw: json,
  };
};

export function createOllamaClient(config: OllamaClientConfig) {
  const timeoutMs = config.timeoutMs ?? 120_000;

  const call = <T>(path: string, init: { method?: "GET" | "POST"; json?: unknown }, parse: (json: unknown) => T) =>
    gatewayRequest(
      {
        provider: "ollama",
        baseUrl: config.baseUrl,
        path,
        timeoutMs,
        ...init,
      },
      parse,
      config.fetchImpl,
    );

  const listModels = async (): Promise<OllamaModel[]> => {
    const models = await call("/api/tags", { method: "GET" }, (json) => {
      const record = asRecord(json);
      if (!Array.isArray(record?.models)) {
        throw new GatewayError({
          message: "Ollama /api/tags response has no models array.",
          provider: "ollama",
          path: "/api/tags",
          status: 200,
          bodyText: JSON.stringify(json).slice(0, 4000),
        });
      }
      return record.models;
    });

    return models.map((entry) => {
      const record = asRecord(entry);
      const name = stringOrNull(record?.name) ?? stringOrNull(record?.model);
      if (name === null) {
        throw new GatewayError({
          message: "Ollama model entry has neither a name nor a model field.",
          provider: "ollama",
          path: "/api/tags",
          status: 200,
          bodyText: JSON.stringify(entry).slice(0, 4000),
        });
      }
      return {
        name,
        model: stringOrNull(record?.model) ?? name,
        digest: stringOrNull(record?.digest),
      };
    });
  };

  const chat = async (input: OllamaChatInput): Promise<OllamaChatResult> => {
    if (typeof input.model !== "string" || input.model === "") {
      throw new Error("Ollama chat requires a model name.");
    }
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
      throw new Error("Ollama chat requires at least one message.");
    }

    return call("/api/chat", {
      method: "POST",
      json: {
        model: input.model,
        messages: input.messages,
        stream: false,
        ...(input.options === undefined ? {} : { options: input.options }),
      },
    }, parseChat);
  };

  return {
    listModels,
    chat,
    /**
     * Runs a chat turn and requires the reply to contain a JSON object accepted
     * by `validate`. A rejected reply throws rather than degrading silently.
     */
    async chatJson<T>(
      input: OllamaChatInput,
      validate: (value: unknown) => T,
    ): Promise<{ value: T; result: OllamaChatResult }> {
      const result = await chat(input);
      const value = validate(extractJsonObject(result.content));
      return { value, result };
    },
  };
}

export type OllamaClient = ReturnType<typeof createOllamaClient>;
