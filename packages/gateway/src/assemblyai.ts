import {
  GatewayError,
  asRecord,
  gatewayRequest,
  numberOrNull,
  sleep,
  stringOrNull,
  type FetchLike,
} from "./http.ts";

/**
 * AssemblyAI through the Sprites gateway.
 *
 * Routes are the documented pre-recorded API, forwarded unchanged by the
 * gateway (https://sprites.dev/api/connectors):
 *   POST   /v2/upload          raw binary body, returns { upload_url }
 *   POST   /v2/transcript      returns the transcript resource (status queued)
 *   GET    /v2/transcript/:id  statuses: queued | processing | completed | error
 *   DELETE /v2/transcript/:id
 *
 * `GET /v2/transcript/:id` is limited to 60 requests per minute per transcript,
 * so polling waits between requests and honours `Retry-After` on 429.
 */

export const DEFAULT_SPEECH_MODELS = ["assemblyai-stt-3-7", "universal-2"] as const;

export type TranscriptStatus = "queued" | "processing" | "completed" | "error";

const TRANSCRIPT_STATUSES: readonly TranscriptStatus[] = ["queued", "processing", "completed", "error"];

export type AssemblyAiTranscript = {
  id: string;
  status: TranscriptStatus;
  text: string | null;
  audioDurationSeconds: number | null;
  error: string | null;
  raw: unknown;
};

export type CreateTranscriptInput = {
  /** A gateway-uploaded audio URL, or any URL AssemblyAI can fetch. */
  audioUrl: string;
  /** Defaults to DEFAULT_SPEECH_MODELS. */
  speechModels?: readonly string[];
  languageDetection?: boolean;
  punctuate?: boolean;
  formatText?: boolean;
};

export type WaitForTranscriptOptions = {
  timeoutMs?: number;
  pollIntervalMs?: number;
};

export type AssemblyAiClientConfig = {
  /** Connection `gateway_base_url` from /v1/gateway/list. Required unless `apiKey` is set. */
  baseUrl?: string;
  /**
   * Direct-transport fallback: the owner's own AssemblyAI key.
   *
   * The Sprites gateway is the primary transport (it injects the credential and
   * keeps the key off the Sprite). When no `assemblyai` connector is authorized
   * for the Sprite, this lets the same documented routes run with an owner key
   * supplied at runtime. Routes and bodies are identical; only the host and the
   * `authorization` header differ.
   */
  apiKey?: string;
  /** Direct-transport host. Defaults to the documented API origin. */
  origin?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Injectable clock wait, so tests can run without real delays. */
  wait?: (ms: number) => Promise<void>;
};

export const ASSEMBLYAI_API_ORIGIN = "https://api.assemblyai.com";

/** AssemblyAI accepted the job but reported failure for the transcript. */
export class TranscriptFailedError extends Error {
  readonly transcript: AssemblyAiTranscript;

  constructor(transcript: AssemblyAiTranscript) {
    super(`AssemblyAI transcript ${transcript.id} failed: ${transcript.error ?? "unknown error"}`);
    this.name = "TranscriptFailedError";
    this.transcript = transcript;
  }
}

const parseTranscript = (json: unknown): AssemblyAiTranscript => {
  const record = asRecord(json);
  const id = stringOrNull(record?.id);
  const status = stringOrNull(record?.status);
  if (id === null) {
    throw new GatewayError({
      message: "AssemblyAI transcript response has no id.",
      provider: "assemblyai",
      path: "/v2/transcript",
      status: 200,
      bodyText: JSON.stringify(json).slice(0, 4000),
    });
  }
  if (status === null || !TRANSCRIPT_STATUSES.includes(status as TranscriptStatus)) {
    throw new GatewayError({
      message: `AssemblyAI transcript ${id} has an unknown status: ${String(status)}`,
      provider: "assemblyai",
      path: `/v2/transcript/${id}`,
      status: 200,
      bodyText: JSON.stringify(json).slice(0, 4000),
    });
  }

  return {
    id,
    status: status as TranscriptStatus,
    text: stringOrNull(record?.text),
    audioDurationSeconds: numberOrNull(record?.audio_duration),
    error: stringOrNull(record?.error),
    raw: json,
  };
};

export function createAssemblyAiClient(config: AssemblyAiClientConfig) {
  const timeoutMs = config.timeoutMs ?? 120_000;
  const wait = config.wait ?? sleep;
  const apiKey = config.apiKey?.trim() ? config.apiKey.trim() : null;
  const baseUrl = apiKey === null ? config.baseUrl : config.origin ?? ASSEMBLYAI_API_ORIGIN;
  if (!baseUrl) {
    throw new Error("AssemblyAI client needs a gateway baseUrl or an apiKey for the direct transport.");
  }
  const headers: Record<string, string> = apiKey === null ? {} : { authorization: apiKey };

  const call = <T>(
    path: string,
    init: { method?: "GET" | "POST" | "DELETE"; json?: unknown; body?: Uint8Array; contentType?: string; timeoutMs?: number },
    parse: (json: unknown) => T,
  ) =>
    gatewayRequest(
      {
        provider: "assemblyai",
        baseUrl,
        path,
        headers,
        ...init,
      },
      parse,
      config.fetchImpl,
    );

  /** Uploads raw bytes (not multipart) and returns AssemblyAI's upload URL. */
  const uploadAudio = async (
    bytes: Uint8Array,
    options: { contentType?: string } = {},
  ): Promise<{ uploadUrl: string; raw: unknown }> => {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      throw new Error("uploadAudio requires a non-empty Uint8Array.");
    }
    return call("/v2/upload", {
      method: "POST",
      body: bytes,
      contentType: options.contentType ?? "application/octet-stream",
      timeoutMs: config.timeoutMs ?? 600_000,
    }, (json) => {
      const uploadUrl = stringOrNull(asRecord(json)?.upload_url);
      if (uploadUrl === null) {
        throw new GatewayError({
          message: "AssemblyAI /v2/upload response has no upload_url.",
          provider: "assemblyai",
          path: "/v2/upload",
          status: 200,
          bodyText: JSON.stringify(json).slice(0, 4000),
        });
      }
      return { uploadUrl, raw: json };
    });
  };

  const createTranscript = async (input: CreateTranscriptInput): Promise<AssemblyAiTranscript> => {
    if (typeof input.audioUrl !== "string" || input.audioUrl === "") {
      throw new Error("createTranscript requires an audioUrl.");
    }
    const speechModels = input.speechModels ?? DEFAULT_SPEECH_MODELS;
    if (!Array.isArray(speechModels) || speechModels.length === 0) {
      throw new Error("createTranscript requires at least one speech model.");
    }

    return call("/v2/transcript", {
      method: "POST",
      json: {
        audio_url: input.audioUrl,
        speech_models: [...speechModels],
        ...(input.languageDetection === undefined ? {} : { language_detection: input.languageDetection }),
        ...(input.punctuate === undefined ? {} : { punctuate: input.punctuate }),
        ...(input.formatText === undefined ? {} : { format_text: input.formatText }),
      },
    }, parseTranscript);
  };

  const getTranscript = (id: string): Promise<AssemblyAiTranscript> => {
    if (typeof id !== "string" || id === "") throw new Error("getTranscript requires a transcript id.");
    return call(`/v2/transcript/${encodeURIComponent(id)}`, { method: "GET", timeoutMs }, parseTranscript);
  };

  const waitForTranscript = async (
    id: string,
    options: WaitForTranscriptOptions = {},
  ): Promise<AssemblyAiTranscript> => {
    const totalMs = options.timeoutMs ?? 300_000;
    const intervalMs = options.pollIntervalMs ?? 3_000;
    const deadline = Date.now() + totalMs;
    let attempts = 0;

    for (;;) {
      attempts += 1;
      let transcript: AssemblyAiTranscript;
      try {
        transcript = await getTranscript(id);
      } catch (error) {
        // Polling is a safe GET: rate limits, 5xx and dropped connections are
        // retried until the deadline, honouring any advertised wait.
        if (
          !(error instanceof GatewayError) ||
          !(error.status === null || error.status === 429 || error.status >= 500) ||
          Date.now() + intervalMs >= deadline
        ) {
          throw error;
        }
        await wait(Math.max(intervalMs, (error.retryAfterSeconds ?? 0) * 1000));
        continue;
      }

      if (transcript.status === "completed") return transcript;
      if (transcript.status === "error") throw new TranscriptFailedError(transcript);

      if (Date.now() + intervalMs >= deadline) {
        throw new GatewayError({
          message: `AssemblyAI transcript ${id} did not complete within ${totalMs} ms (${attempts} polls).`,
          provider: "assemblyai",
          path: `/v2/transcript/${encodeURIComponent(id)}`,
          status: null,
        });
      }
      await wait(intervalMs);
    }
  };

  const deleteTranscript = async (id: string): Promise<void> => {
    if (typeof id !== "string" || id === "") throw new Error("deleteTranscript requires a transcript id.");
    await call(`/v2/transcript/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs }, (json) => json);
  };

  return {
    uploadAudio,
    createTranscript,
    getTranscript,
    waitForTranscript,
    deleteTranscript,
  };
}

export type AssemblyAiClient = ReturnType<typeof createAssemblyAiClient>;
