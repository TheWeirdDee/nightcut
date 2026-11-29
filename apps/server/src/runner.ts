import { spawn } from "node:child_process";
import { join } from "node:path";

/**
 * Bounded scene-range runner (PRD 7.2).
 *
 * The worker owns the child process: a hard deadline and a no-progress watchdog
 * kill the whole process group, and only JSONL on stdout is treated as state.
 * stderr is captured for diagnostics and never parsed.
 */

export type RunnerEvent = { event: string } & Record<string, unknown>;

export type RenderRequest = {
  schemaVersion: 1;
  entryPoint: string;
  compositionId: string;
  plan: unknown;
  startFrame: number;
  endFrame: number;
  outputPath: string;
  concurrency: number;
};

export type RenderOutcome =
  | { ok: true; outputPath: string; elapsedMs: number; events: RunnerEvent[] }
  | {
      ok: false;
      classification: string;
      details: string;
      code: string | null;
      exitCode: number | null;
      events: RunnerEvent[];
    };

export type RenderOptions = {
  rendererDir: string;
  request: RenderRequest;
  onEvent?: (event: RunnerEvent) => void;
  onSpawn?: (pid: number) => void;
  noProgressTimeoutMs?: number;
  deadlineMs?: number;
  /** Polled while rendering; returning true kills the renderer (cancel, lost lease). */
  shouldAbort?: () => boolean;
};

const activeKills = new Set<() => void>();

/** Stops every renderer this process started. Used on worker shutdown. */
export const killActiveRenders = (): void => {
  for (const kill of activeKills) kill();
};

const SCRIPT = "scripts/render-range.mjs";

export const renderRange = (options: RenderOptions): Promise<RenderOutcome> =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    const events: RunnerEvent[] = [];
    const child = spawn(process.execPath, [join(options.rendererDir, SCRIPT)], {
      cwd: options.rendererDir,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    if (child.pid) options.onSpawn?.(child.pid);

    let stderr = "";
    let buffer = "";
    let settled = false;
    let lastProgressAt = Date.now();

    const killTree = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* already gone */
        }
      }
    };

    const killNow = () => killTree("SIGKILL");
    activeKills.add(killNow);

    const watchdog = setInterval(() => {
      if (settled) return;
      let abort = false;
      try {
        abort = options.shouldAbort?.() === true;
      } catch {
        /* a busy database is not a reason to kill a healthy render */
      }
      if (abort) {
        killNow();
        finish({
          ok: false,
          classification: "RENDER_ABORTED",
          details: "The render was stopped before it completed.",
          code: null,
          exitCode: null,
          events,
        });
        return;
      }
      if (Date.now() - lastProgressAt > (options.noProgressTimeoutMs ?? 120_000)) {
        killTree("SIGKILL");
        finish({
          ok: false,
          classification: "RENDER_STALLED",
          details: "No runner progress within the watchdog window.",
          code: null,
          exitCode: null,
          events,
        });
      }
    }, 1_000);

    const deadlineMs = Math.min(2_000_000_000, Math.max(60_000, options.deadlineMs ?? 30 * 60_000));
    if (deadlineMs !== (options.deadlineMs ?? 30 * 60_000)) {
      stderr += `\n[watchdog] deadline clamped to ${deadlineMs} ms`;
    }
    const deadline = setTimeout(() => {
      if (settled) return;
      killTree("SIGKILL");
      finish({
        ok: false,
        classification: "RENDER_TIMEOUT",
        details: `Render exceeded the ${Math.round(deadlineMs / 1000)}s chunk deadline.`,
        code: null,
        exitCode: null,
        events,
      });
    }, deadlineMs);

    const finish = (outcome: RenderOutcome) => {
      if (settled) return;
      settled = true;
      activeKills.delete(killNow);
      clearInterval(watchdog);
      clearTimeout(deadline);
      resolve(outcome);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line === "") continue;
        try {
          const event = JSON.parse(line) as RunnerEvent;
          events.push(event);
          lastProgressAt = Date.now();
          options.onEvent?.(event);
          if (event.event === "failed") {
            finish({
              ok: false,
              classification: String(event.classification ?? "RENDER_FAILED"),
              details: String(event.details ?? ""),
              code: event.code === undefined ? null : String(event.code),
              exitCode: null,
              events,
            });
          }
        } catch {
          stderr += `\n[unparseable runner line] ${line.slice(0, 200)}`;
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 40_000) stderr = stderr.slice(-20_000);
    });

    child.on("error", (error) => {
      finish({
        ok: false,
        classification: "RUNNER_CRASH",
        details: error.message,
        code: null,
        exitCode: null,
        events,
      });
    });

    child.on("close", (exitCode) => {
      if (settled) return;
      const completed = events.find((event) => event.event === "completed");
      if (exitCode === 0 && completed) {
        finish({
          ok: true,
          outputPath: String(completed.outputPath ?? options.request.outputPath),
          elapsedMs: Number(completed.elapsedMs ?? Date.now() - startedAt),
          events,
        });
        return;
      }
      finish({
        ok: false,
        classification: "RENDER_FAILED",
        details: stderr.trim().slice(-1500) || `Runner exited with ${String(exitCode)} and no completion event.`,
        code: null,
        exitCode,
        events,
      });
    });

    // A child that dies before reading its request must not crash the worker.
    child.stdin.on("error", (error) => {
      stderr += `\n[runner stdin] ${error.message}`;
    });
    child.stdin.end(JSON.stringify(options.request));
  });

/** Failure classes that are worth retrying without changing anything. */
export const TRANSIENT_CLASSIFICATIONS = new Set([
  "RENDER_STALLED",
  "RENDER_TIMEOUT",
  "BROWSER_UNAVAILABLE",
  "RENDER_FAILED",
]);

/** Failures no retry can fix; they need the owner. */
export const DETERMINISTIC_CLASSIFICATIONS = new Set([
  "PROPS_REJECTED",
  "BAD_REQUEST",
  "BAD_RANGE",
  "DISK_LOW",
]);
