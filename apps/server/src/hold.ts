import { existsSync } from "node:fs";
import { request } from "node:http";

/**
 * Sprite active-task hold (PRD 13.1).
 *
 * A managed service does not by itself keep a Sprite awake, so the worker holds a
 * task while it owns a job: create, refresh every minute, delete when the job
 * stops. The short expiry bounds idle time if the worker dies.
 *
 * The management API is HTTP over a unix socket that only exists inside a
 * Sprite. Elsewhere the hold reports `unavailable` and does nothing.
 */

export const SPRITE_API_SOCKET = "/.sprite/api.sock";

export type HoldStatus = "active" | "failed" | "released" | "unavailable";

export type HoldTransport = (method: "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<number>;

export const socketTransport =
  (socketPath: string = SPRITE_API_SOCKET): HoldTransport =>
  (method, path, body) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const outgoing = request(
        {
          socketPath,
          method,
          path,
          headers: {
            host: "sprite",
            ...(payload === null
              ? {}
              : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }),
          },
          timeout: 10_000,
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode ?? 0));
        },
      );
      outgoing.on("timeout", () => outgoing.destroy(new Error("Sprite task request timed out.")));
      outgoing.on("error", reject);
      outgoing.end(payload ?? undefined);
    });

export type SpriteHold = { release: () => Promise<void> };

export type HoldOptions = {
  jobId: string;
  /** Defaults to the Sprite socket when it exists. */
  transport?: HoldTransport | null;
  refreshMs?: number;
  onStatus?: (status: HoldStatus, detail: string | null) => void;
};

export const startSpriteHold = async (options: HoldOptions): Promise<SpriteHold> => {
  const transport =
    options.transport !== undefined ? options.transport : existsSync(SPRITE_API_SOCKET) ? socketTransport() : null;
  if (!transport) {
    options.onStatus?.("unavailable", "No Sprite management socket; the host is not held awake.");
    return { release: async () => {} };
  }

  const name = `nightcut-${options.jobId.replace(/[^a-zA-Z0-9-]/g, "-")}`;
  let reported: HoldStatus | null = null;
  const report = (status: HoldStatus, detail: string | null = null) => {
    // Only changes are interesting; a healthy refresh each minute is not.
    if (status === reported) return;
    reported = status;
    options.onStatus?.(status, detail);
  };
  const succeeded = (status: number) => status >= 200 && status < 300;

  const create = async (): Promise<void> => {
    const status = await transport("POST", "/v1/tasks", { name, expire: "5m" });
    if (succeeded(status)) return report("active");
    // The name survives a worker restart, so an existing task is refreshed instead.
    const refreshed = await transport("PUT", `/v1/tasks/${name}`, { expire: "5m" });
    if (succeeded(refreshed)) return report("active");
    report("failed", `Create returned HTTP ${status}, refresh returned HTTP ${refreshed}.`);
  };
  const refresh = async (): Promise<void> => {
    const status = await transport("PUT", `/v1/tasks/${name}`, { expire: "5m" });
    if (succeeded(status)) return report("active");
    await create();
  };
  const guarded = async (action: () => Promise<void>): Promise<void> => {
    try {
      await action();
    } catch (error) {
      report("failed", error instanceof Error ? error.message : String(error));
    }
  };

  await guarded(create);
  const timer = setInterval(() => void guarded(refresh), options.refreshMs ?? 60_000);

  return {
    release: async () => {
      clearInterval(timer);
      await guarded(async () => {
        const status = await transport("DELETE", `/v1/tasks/${name}`);
        if (succeeded(status) || status === 404) report("released");
        else report("failed", `Delete returned HTTP ${status}; the task expires on its own within five minutes.`);
      });
    },
  };
};
