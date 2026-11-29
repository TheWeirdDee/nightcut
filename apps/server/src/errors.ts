import { GatewayError } from "../../../packages/gateway/src/http.ts";
import { ConnectorNotConfiguredError } from "../../../packages/gateway/src/discovery.ts";
import { TranscriptFailedError } from "../../../packages/gateway/src/assemblyai.ts";

/**
 * Error vocabulary (PRD 5.3). Every code has one safe sentence and one next
 * action; raw stacks and provider bodies never reach the browser unfiltered.
 */
export type ErrorCode =
  | "PROJECT_INVALID"
  | "UNSUPPORTED_PROJECT"
  | "ASSET_MISSING"
  | "CONNECTOR_UNAVAILABLE"
  | "BUDGET_EXCEEDED"
  | "DISK_LOW"
  | "TRANSCRIPT_UNCERTAIN"
  | "NO_APPROVED_TAKE"
  | "RETRY_EXHAUSTED"
  | "BACKUP_FAILED"
  | "RATE_LIMITED"
  | "CONFLICT"
  | "FORBIDDEN"
  | "SESSION_EXPIRED"
  | "NOT_FOUND"
  | "VALIDATION"
  | "INTERNAL";

export const ERROR_COPY: Record<ErrorCode, { message: string; action: string }> = {
  PROJECT_INVALID: { message: "Review the project manifest.", action: "Open the project and fix the listed issues." },
  UNSUPPORTED_PROJECT: { message: "Register a compatible Remotion project.", action: "Check the supported manifest format in the docs." },
  ASSET_MISSING: { message: "Add the missing asset and validate again.", action: "Upload the asset listed in the validation report." },
  CONNECTOR_UNAVAILABLE: { message: "Reconnect the service in Fly.io.", action: "Open Settings, then Connections, and run the connection test." },
  BUDGET_EXCEEDED: { message: "Production stopped: the render budget frozen in its brief was reached.", action: "Start a new brief with a higher render-minute cap." },
  DISK_LOW: { message: "Free storage before continuing.", action: "Remove old attempts or deliveries, then retry." },
  TRANSCRIPT_UNCERTAIN: { message: "The spoken take could not be confirmed. Review this section.", action: "Listen to the take and decide in Review." },
  NO_APPROVED_TAKE: { message: "Choose an approved replacement.", action: "Approve a take for this scene or start a new brief." },
  RETRY_EXHAUSTED: { message: "Nightcut could not recover this scene within its retry limit.", action: "Inspect the failure, then retry the production." },
  BACKUP_FAILED: { message: "Export checked, but delivery backup failed. Retry backup.", action: "Fix the backup target and retry from the production page." },
  RATE_LIMITED: { message: "Service busy. Retrying automatically.", action: "No action needed; Nightcut backs off with the provider's retry window." },
  CONFLICT: { message: "This production changed. Refresh and try again.", action: "Reload the page to get the current state." },
  FORBIDDEN: { message: "You do not have access to this production.", action: "Sign in as the workspace owner." },
  SESSION_EXPIRED: { message: "Your session expired. Sign in again.", action: "Sign in to continue." },
  NOT_FOUND: { message: "That item does not exist.", action: "Return to the list and pick an existing item." },
  VALIDATION: { message: "Some values were rejected.", action: "Correct the highlighted fields." },
  INTERNAL: { message: "Something went wrong. Try again.", action: "If it repeats, send the request reference to the operator." },
};

export class NightcutError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly fieldErrors: { path: string; message: string }[];
  readonly retryable: boolean;

  constructor(
    code: ErrorCode,
    options: { status?: number; message?: string; fieldErrors?: { path: string; message: string }[]; retryable?: boolean } = {},
  ) {
    super(options.message ?? ERROR_COPY[code].message);
    this.name = "NightcutError";
    this.code = code;
    this.status = options.status ?? statusFor(code);
    this.fieldErrors = options.fieldErrors ?? [];
    this.retryable = options.retryable ?? code === "RATE_LIMITED";
  }
}

export const statusFor = (code: ErrorCode): number => {
  switch (code) {
    case "FORBIDDEN":
      return 403;
    case "SESSION_EXPIRED":
      return 401;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "VALIDATION":
    case "PROJECT_INVALID":
    case "UNSUPPORTED_PROJECT":
    case "ASSET_MISSING":
    case "NO_APPROVED_TAKE":
      return 422;
    case "BUDGET_EXCEEDED":
    case "DISK_LOW":
      return 409;
    case "CONNECTOR_UNAVAILABLE":
    case "BACKUP_FAILED":
      return 503;
    case "RATE_LIMITED":
      return 429;
    default:
      return 500;
  }
};

/**
 * Turns any provider/transport error into one safe sentence that names the real
 * status. A billing block (402) and a permission block (401/403) are different
 * owner actions, so they are described as such.
 */
export const describeGatewayError = (error: unknown): string => {
  if (error instanceof NightcutError) return `${error.code}: ${error.message}`;
  if (error instanceof ConnectorNotConfiguredError) return `CONNECTOR_UNAVAILABLE: ${error.message}`;
  if (error instanceof TranscriptFailedError) {
    return `TRANSCRIPT_FAILED: AssemblyAI reported "${error.transcript.error ?? "unknown error"}" for transcript ${error.transcript.id}.`;
  }
  if (error instanceof GatewayError) {
    const status = error.status ?? "no response";
    const body = (error.bodyText ?? "").replace(/\s+/g, " ").slice(0, 240);
    if (error.status === 402) {
      return `${error.provider.toUpperCase()}_PAYMENT_REQUIRED (HTTP 402): the ${error.provider} account has no usage credits or plan. Provider said: ${body}`;
    }
    if (error.status === 401 || error.status === 403) {
      return `CONNECTOR_UNAVAILABLE (HTTP ${String(status)}): ${error.provider} rejected the call. ${body}`;
    }
    if (error.status === 429) {
      return `RATE_LIMITED (HTTP 429): ${error.provider} asked to retry after ${String(error.retryAfterSeconds ?? "an advertised delay")}s.`;
    }
    return `${error.provider.toUpperCase()}_ERROR (HTTP ${String(status)}) on ${error.path}: ${body || error.message}`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
};

/**
 * Strips credentials and host directory paths from diagnostic text before it is
 * sent to a model, stored as an error or shown in the browser.
 */
export const redact = (text: string): string =>
  text
    .replace(/((?:authorization|api[_-]?key|token|password|secret)["']?\s*[:=]\s*)(?:bearer\s+)?[^\s"',;]+/gi, "$1[redacted]")
    .replace(/(^|[\s'"(=])(?:[A-Za-z]:)?(?:[\\/][\w.@-]+){2,}(?=[\\/])/g, "$1…");

/** Classification for a provider failure, used by the job state machine. */
export const classifyProviderFailure = (error: unknown): "UNKNOWN_PAYMENT" | "UNAUTHORIZED" | "RATE_LIMITED" | "TRANSIENT" | "FATAL" => {
  const status = error instanceof GatewayError ? error.status : null;
  if (status === 402) return "UNKNOWN_PAYMENT";
  if (status === 401 || status === 403) return "UNAUTHORIZED";
  if (status === 429 || (status !== null && status >= 500)) return "RATE_LIMITED";
  if (status === null) return "TRANSIENT";
  return "FATAL";
};
