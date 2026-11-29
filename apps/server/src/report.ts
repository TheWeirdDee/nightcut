import type { HeardWord } from "./align.ts";

/**
 * Captions and the verification report (PRD 10.3).
 *
 * Captions come from the actual transcript word timings of the delivered audio,
 * not from the approved script, so they describe what the viewer hears.
 */

export type Cue = { startMs: number; endMs: number; text: string };

const MAX_CUE_MS = 6_000;
const MAX_LINE_CHARS = 42;
const MAX_CUE_LINES = 2;

/** Greedy line wrap. A single word longer than a line keeps a line to itself. */
export const wrapCue = (text: string): string[] => {
  const lines: string[] = [];
  for (const word of text.split(" ")) {
    const last = lines[lines.length - 1];
    if (last !== undefined && last.length + 1 + word.length <= MAX_LINE_CHARS) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
};

export const buildCues = (words: HeardWord[]): Cue[] => {
  const cues: Cue[] = [];
  let current: HeardWord[] = [];
  const flush = () => {
    if (current.length === 0) return;
    cues.push({
      startMs: Math.round(current[0]!.start),
      endMs: Math.round(current[current.length - 1]!.end),
      text: current.map((word) => word.text).join(" "),
    });
    current = [];
  };
  for (const word of words) {
    if (current.length === 0) {
      current.push(word);
      continue;
    }
    const start = current[0]!.start;
    const candidate = [...current, word].map((entry) => entry.text).join(" ");
    if (word.end - start > MAX_CUE_MS || wrapCue(candidate).length > MAX_CUE_LINES) flush();
    current.push(word);
  }
  flush();
  return cues;
};

const stampSrt = (ms: number): string => {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
};

const stampVtt = (ms: number): string => stampSrt(ms).replace(",", ".");

export const buildSrt = (words: HeardWord[]): string =>
  buildCues(words)
    .map((cue, index) => `${index + 1}\n${stampSrt(cue.startMs)} --> ${stampSrt(cue.endMs)}\n${wrapCue(cue.text).join("\n")}\n`)
    .join("\n");

export const buildVtt = (words: HeardWord[], note?: string): string =>
  `WEBVTT\n\n${note ? `NOTE\n${note}\n\n` : ""}${buildCues(words)
    .map((cue) => `${stampVtt(cue.startMs)} --> ${stampVtt(cue.endMs)}\n${wrapCue(cue.text).join("\n")}\n`)
    .join("\n")}`;

export type ReportCheck = {
  type: string;
  status: "PASS" | "WARN" | "FAIL" | "UNCERTAIN" | "HUMAN_CONFIRMED" | "SIMULATED";
  scope: string;
  detail: string;
  observed: unknown;
};

export type ReportScene = {
  sceneId: string;
  label: string;
  startFrame: number;
  endFrame: number;
  bindingKey: string | null;
  activeAssetId: string | null;
  expectedText: string | null;
  heardText: string | null;
  wer: number | null;
  status: "PASS" | "WARN" | "FAIL" | "UNCERTAIN" | "HUMAN_CONFIRMED" | "SIMULATED" | "NOT_APPLICABLE";
  diff: string | null;
};

export type VerificationReport = {
  schemaVersion: 1;
  /** `simulated` means no provider ran. Absent on reports made before the field existed. */
  providerMode?: "live" | "simulated";
  jobId: string;
  projectName: string;
  sourceHash: string;
  manifestHash: string;
  generation: number;
  generatedAt: string;
  delivered: boolean;
  scope: string[];
  limitations: string[];
  output: {
    sha256: string;
    bytes: number;
    frames: number | null;
    durationSeconds: number | null;
    width: number | null;
    height: number | null;
    fps: string | null;
    videoCodec: string | null;
    audioCodec: string | null;
    audioSampleRate: number | null;
  } | null;
  checks: ReportCheck[];
  scenes: ReportScene[];
  captions: { srtSha256: string | null; vttSha256: string | null; cues: number };
  findings: { code: string; severity: string; sceneId: string | null; expected: string | null; observed: string | null }[];
  decisions: { actor: string; action: string | null; outcome: string | null; validation: string }[];
  backup: { target: string; state: string; verifiedAt: string | null; note: string };
  toolchain: Record<string, string>;
};

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Self-contained HTML report: no remote scripts, no inline event handlers. */
export const renderReportHtml = (report: VerificationReport): string => {
  const rows = (checks: ReportCheck[]) =>
    checks
      .map(
        (check) =>
          `<tr><td>${escapeHtml(check.type)}</td><td><span class="status ${check.status.toLowerCase()}">${check.status}</span></td><td>${escapeHtml(check.scope)}</td><td>${escapeHtml(check.detail)}</td></tr>`,
      )
      .join("");
  const sceneRows = report.scenes
    .map(
      (scene) =>
        `<tr><td>${escapeHtml(scene.sceneId)}</td><td>${escapeHtml(scene.label)}</td><td>${escapeHtml(scene.activeAssetId ?? "none")}</td><td>${scene.wer === null ? "n/a" : scene.wer.toFixed(3)}</td><td><span class="status ${scene.status.toLowerCase()}">${scene.status}</span></td><td><code>${escapeHtml(scene.heardText ?? "")}</code></td></tr>`,
    )
    .join("");
  const findingRows = report.findings
    .map(
      (finding) =>
        `<tr><td>${escapeHtml(finding.code)}</td><td>${escapeHtml(finding.severity)}</td><td>${escapeHtml(finding.sceneId ?? "-")}</td><td>${escapeHtml(finding.expected ?? "")}</td><td>${escapeHtml(finding.observed ?? "")}</td></tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nightcut verification report ${escapeHtml(report.jobId)}</title>
<style>
:root{color-scheme:dark}
body{margin:0;padding:40px;background:#101116;color:#F1F3F7;font:15px/1.55 Inter,system-ui,sans-serif}
h1{font-size:28px;margin:0 0 4px}h2{font-size:17px;margin:32px 0 10px;color:#B6A8FF}
.meta{color:#A7ADBC;font-size:13px}
table{width:100%;border-collapse:collapse;background:#171922;border:1px solid #242833;border-radius:10px;overflow:hidden;margin-top:8px}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid #242833;font-size:13px;vertical-align:top}
th{color:#A7ADBC;font-weight:500;background:#14161d}
code{font-family:ui-monospace,monospace;font-size:12px;color:#A7ADBC}
.status{font-size:11px;letter-spacing:.06em;padding:2px 7px;border-radius:999px;border:1px solid currentColor}
.pass{color:#67D6A2}.warn,.uncertain,.human_confirmed,.simulated{color:#F1B66A}.fail{color:#FF8989}.not_applicable{color:#A7ADBC}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-top:10px}
.card{background:#171922;border:1px solid #242833;border-radius:10px;padding:14px}
.card b{display:block;font-size:12px;color:#A7ADBC;font-weight:500;margin-bottom:6px}
.note{color:#A7ADBC;font-size:13px;margin-top:10px}
.banner{border:2px solid #F1B66A;color:#F1B66A;border-radius:10px;padding:12px 14px;margin:16px 0;font-weight:600}
</style></head><body>
<h1>Verification report</h1>
<p class="meta">${escapeHtml(report.projectName)} · job ${escapeHtml(report.jobId)} · generation ${report.generation} · generated ${escapeHtml(report.generatedAt)}</p>
${report.providerMode === "simulated" ? `<p class="banner">${escapeHtml(report.limitations[0] ?? "Simulated provider run.")}</p>` : ""}
<p class="meta">Delivered: <b>${report.delivered ? "yes" : "no"}</b> · manifest ${escapeHtml(report.manifestHash.slice(0, 16))}… · source ${escapeHtml(report.sourceHash.slice(0, 16))}…</p>
<h2>Output</h2>
<div class="grid">
<div class="card"><b>SHA-256</b><code>${escapeHtml(report.output?.sha256 ?? "not produced")}</code></div>
<div class="card"><b>Bytes</b>${report.output?.bytes ?? 0}</div>
<div class="card"><b>Frames</b>${report.output?.frames ?? "unknown"}</div>
<div class="card"><b>Duration</b>${report.output?.durationSeconds?.toFixed(3) ?? "unknown"} s</div>
<div class="card"><b>Video</b>${escapeHtml(report.output?.videoCodec ?? "-")} ${report.output?.width ?? "-"}x${report.output?.height ?? "-"} @ ${escapeHtml(report.output?.fps ?? "-")}</div>
<div class="card"><b>Audio</b>${escapeHtml(report.output?.audioCodec ?? "-")} ${report.output?.audioSampleRate ?? "-"} Hz</div>
</div>
<h2>Checks</h2>
<table><thead><tr><th>Check</th><th>Status</th><th>Scope</th><th>Observed</th></tr></thead><tbody>${rows(report.checks)}</tbody></table>
<h2>Scene narration</h2>
<table><thead><tr><th>Scene</th><th>Label</th><th>Take</th><th>WER</th><th>Status</th><th>Heard</th></tr></thead><tbody>${sceneRows}</tbody></table>
<h2>Findings</h2>
<table><thead><tr><th>Code</th><th>Severity</th><th>Scene</th><th>Expected</th><th>Observed</th></tr></thead><tbody>${findingRows || "<tr><td colspan=\"5\">No findings.</td></tr>"}</tbody></table>
<h2>Scope and limitations</h2>
<p>Checks performed: ${escapeHtml(report.scope.join("; "))}.</p>
<p class="note">${escapeHtml(report.limitations.join(" "))}</p>
<p class="note">Backup: ${escapeHtml(report.backup.target)} (${escapeHtml(report.backup.state)}) ${escapeHtml(report.backup.note)}</p>
<p class="note">Toolchain: ${escapeHtml(Object.entries(report.toolchain).map(([key, value]) => `${key} ${value}`).join(", "))}</p>
</body></html>`;
};
