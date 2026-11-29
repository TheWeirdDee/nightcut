/**
 * Shared transport for Sprites gateway connectors.
 *
 * URL shape is the documented one (https://sprites.dev/api/connectors):
 *   https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/<path>
 *
 * The gateway authenticates the calling Sprite and injects the provider
 * credential, so these clients never hold or send a provider token.
 */

export type GatewayProvider = "ollama" | "assemblyai" | "sprites";

export type FetchLike = typeof fetch;

export type GatewayErrorInit = {
  message: string;
  provider: GatewayProvider;
  path: string;
  status?: number | null;
  bodyText?: string | null;
  retryAfterSeconds?: number | null;
  cause?: unknown;
};

export class GatewayError extends Error {
  readonly provider: GatewayProvider;
  readonly path: string;
  readonly status: number | null;
  readonly bodyText: string | null;
  readonly retryAfterSeconds: number | null;

  constructor(init: GatewayErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "GatewayError";
    this.provider = init.provider;
    this.path = init.path;
    this.status = init.status ?? null;
    this.bodyText = init.bodyText ?? null;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
  }
}

export type GatewayRequest = {
  provider: GatewayProvider;
  /** Gateway base URL for this connection, e.g. the `gateway_base_url` from /v1/gateway/list. */
  baseUrl: string;
  /** Provider path, e.g. "/api/chat" or "/v2/transcript". */
  path: string;
  method?: "GET" | "POST" | "DELETE";
  json?: unknown;
  body?: Uint8Array;
  contentType?: string;
  timeoutMs?: number;
  /** Extra headers. Only the direct-transport fallback sets an auth header. */
  headers?: Record<string, string>;
};

const MAX_BODY_CHARS = 4000;

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const sleep = sleepFor;

const parseRetryAfter = (value: string | null): number | null => {
  if (value === null) return null;
  const seconds = Number(value.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
};

const truncate = (value: string): string =>
  value.length > MAX_BODY_CHARS ? `${value.slice(0, MAX_BODY_CHARS)}…` : value;

export const buildGatewayUrl = (baseUrl: string, path: string): string => {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]+/.test(trimmed)) {
    throw new Error(`Gateway base URL must be an absolute http(s) URL, received "${baseUrl}".`);
  }
  return `${trimmed}${path.startsWith("/") ? path : `/${path}`}`;
};

/**
 * Performs one gateway request and hands the parsed JSON body to `parse`.
 * Non-2xx responses throw `GatewayError` carrying status, body excerpt and
 * `Retry-After`, so callers can back off without guessing.
 */
export async function gatewayRequest<T>(
  request: GatewayRequest,
  parse: (json: unknown) => T,
  fetchImpl: FetchLike = fetch,
): Promise<T> {
  const method = request.method ?? "GET";
  const url = buildGatewayUrl(request.baseUrl, request.path);

  const headers: Record<string, string> = { accept: "application/json", ...request.headers };
  let body: BodyInit | undefined;
  if (request.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(request.json);
  } else if (request.body !== undefined) {
    headers["content-type"] = request.contentType ?? "application/octet-stream";
    body = request.body as unknown as BodyInit;
  }

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(request.timeoutMs ?? 60_000),
    });
  } catch (error) {
    throw new GatewayError({
      message: `${request.provider} gateway request failed before a response: ${method} ${request.path}`,
      provider: request.provider,
      path: request.path,
      cause: error,
    });
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new GatewayError({
      message: `${request.provider} gateway response body could not be read: ${method} ${request.path}`,
      provider: request.provider,
      path: request.path,
      status: response.status,
      cause: error,
    });
  }

  if (!response.ok) {
    throw new GatewayError({
      message: `${request.provider} gateway returned HTTP ${response.status} for ${method} ${request.path}`,
      provider: request.provider,
      path: request.path,
      status: response.status,
      bodyText: truncate(text),
      retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")),
    });
  }

  if (text.trim() === "") {
    throw new GatewayError({
      message: `${request.provider} gateway returned an empty body for ${method} ${request.path}`,
      provider: request.provider,
      path: request.path,
      status: response.status,
      bodyText: null,
    });
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new GatewayError({
      message: `${request.provider} gateway returned non-JSON for ${method} ${request.path}`,
      provider: request.provider,
      path: request.path,
      status: response.status,
      bodyText: truncate(text),
      cause: error,
    });
  }

  return parse(json);
}

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export const stringOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

export const numberOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
