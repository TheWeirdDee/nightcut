#!/usr/bin/env node
/**
 * Connector readiness check. Run this inside the authorized Sprite:
 *
 *   cd /home/sprite/nightcut
 *   node packages/gateway/scripts/check-connectors.mjs
 *
 * It discovers connectors from GET /v1/gateway/list (no hardcoded connection
 * IDs) and then exercises each configured one for real:
 *
 *   ollama      /api/tags, then one /api/chat turn whose reply must contain the
 *               JSON object the prompt asked for, validated locally
 *   assemblyai  upload -> transcript -> poll -> delete on a real WAV
 *
 * A connector that is not configured prints SKIP and is not treated as a
 * failure, so this stays green while connectors are still being added, and
 * turns into the acceptance test the moment they appear.
 *
 * Exit codes: 0 all configured connectors passed, 1 a configured connector failed.
 */
import { readFile } from "node:fs/promises";
import { listConnections } from "../src/discovery.ts";
import { createOllamaClient } from "../src/ollama.ts";
import { createAssemblyAiClient, DEFAULT_SPEECH_MODELS } from "../src/assemblyai.ts";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};

const audioPath = flag("--audio", "examples/sample-project/audio/take_b_repair.wav");
const model = flag("--model", "gpt-oss:20b");

const failures = [];
const section = async (name, run) => {
  try {
    await run();
  } catch (error) {
    failures.push(name);
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.log(`[${name}] FAIL ${detail}`);
    if (error && typeof error === "object" && "status" in error && error.status !== null) {
      console.log(`[${name}]      status=${error.status} body=${JSON.stringify(error.bodyText ?? "").slice(0, 500)}`);
    }
  }
};

const connections = await listConnections();
console.log(`[gateway] connections=${connections.length} ${connections.map((c) => `${c.provider}:${c.id}`).join(" ") || "(none)"}`);

const ollama = connections.find((connection) => connection.provider === "ollama");
if (!ollama) {
  console.log("[ollama] SKIP no authorized connector visible from this Sprite");
} else {
  await section("ollama", async () => {
    const client = createOllamaClient({ baseUrl: ollama.gatewayBaseUrl });
    const models = await client.listModels();
    console.log(`[ollama] models=${models.length} first=${models.slice(0, 5).map((m) => m.name).join(",")}`);

    const { value, result } = await client.chatJson(
      {
        model,
        messages: [
          { role: "system", content: "You are a JSON-only responder. Never add prose." },
          {
            role: "user",
            content: 'Reply with exactly this JSON shape: {"ok": true, "note": "<one short sentence>"}',
          },
        ],
        options: { temperature: 0 },
      },
      (raw) => {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("reply is not a JSON object");
        if (raw.ok !== true) throw new Error("reply does not contain ok: true");
        return { ok: true, note: typeof raw.note === "string" ? raw.note : null };
      },
    );
    console.log(
      `[ollama] chat model=${result.model || model} done=${result.done} eval=${result.evalCount} totalMs=${result.totalDurationMs} note=${JSON.stringify(value.note)}`,
    );
  });
}

const assemblyai = connections.find((connection) => connection.provider === "assemblyai");
const directKey = process.env.ASSEMBLYAI_API_KEY?.trim() || null;
if (!assemblyai && !directKey) {
  console.log("[assemblyai] SKIP no authorized connector visible from this Sprite and no owner key");
} else {
  await section("assemblyai", async () => {
    console.log(
      assemblyai
        ? `[assemblyai] transport=gateway connection=${assemblyai.id}`
        : "[assemblyai] transport=direct (owner key; no connector authorized for this Sprite)",
    );
    const client = createAssemblyAiClient(
      assemblyai ? { baseUrl: assemblyai.gatewayBaseUrl } : { apiKey: directKey },
    );
    const bytes = await readFile(audioPath);
    const upload = await client.uploadAudio(new Uint8Array(bytes));
    console.log(`[assemblyai] uploaded ${bytes.byteLength} bytes from ${audioPath}`);

    const created = await client.createTranscript({
      audioUrl: upload.uploadUrl,
      speechModels: DEFAULT_SPEECH_MODELS,
      punctuate: true,
      formatText: true,
    });
    console.log(`[assemblyai] transcript id=${created.id} status=${created.status}`);

    const done = await client.waitForTranscript(created.id, { timeoutMs: 180_000, pollIntervalMs: 3_000 });
    console.log(
      `[assemblyai] completed duration=${done.audioDurationSeconds}s text=${JSON.stringify(done.text)}`,
    );

    await client.deleteTranscript(done.id);
    console.log(`[assemblyai] deleted ${done.id}`);
  });
}

if (failures.length > 0) {
  console.log(`RESULT failed: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("RESULT ok");
