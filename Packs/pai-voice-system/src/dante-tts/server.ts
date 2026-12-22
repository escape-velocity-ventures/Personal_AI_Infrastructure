/**
 * Dante TTS Gateway
 *
 * HTTP endpoint that accepts text, converts it to speech via a local
 * Qwen3-TTS server, and plays it through the Dante USB I/O Module
 * on the local machine.
 *
 * Any agent on the network can POST text here and have it spoken
 * on the Dante audio network.
 *
 * Endpoints:
 *   POST /tts          — TTS and RETURN wav bytes (no local playback; for Slack upload)
 *   POST /speak        — TTS and play immediately
 *   POST /speak/queue  — Queue for sequential playback (no overlapping)
 *   GET  /health       — Health check
 *   GET  /voices       — List available voices
 *   GET  /status       — Queue status
 *   DELETE /speak/queue — Clear the queue
 */

// ── Config ──────────────────────────────────────────────────────

const PORT = parseInt(process.env.DANTE_TTS_PORT || "8770");
// Default points at the in-cluster CUDA engine VIP (kube-vip LB, qwen3-tts-lb).
// The local MLX server (plato.local:8889) was decommissioned 2026-06-14.
const QWEN_TTS_URL = process.env.QWEN_TTS_URL || "http://192.168.7.11:8889";
const DEFAULT_VOICE = process.env.DEFAULT_VOICE || "aurelia";
const API_TOKEN = process.env.DANTE_TTS_TOKEN || ""; // Optional auth
const MAX_TEXT_LENGTH = 5000;
const TEMP_DIR = process.env.DANTE_TTS_TEMP || "/tmp/dante-tts";
const TTS_TIMEOUT_MS = 30_000;
const DANTE_OUTPUT_DEVICE = process.env.DANTE_OUTPUT_DEVICE || "Dante USB I/O Module";
const SWITCH_AUDIO_SOURCE = "/opt/homebrew/bin/SwitchAudioSource";
// Plays to one device without changing the system default output, and reports
// whether a real mic (Logitech BRIO for a handed-off iPhone call) is running.
const AUDIO_ROUTE = process.env.AUDIO_ROUTE_BIN
  || "/Users/benjamin/.openclaw/workspace/services/dante-tts/audio-route";
// Utterance gain while a call mic is hot, or while some other app is playing.
// Leaves the Dante zone volume alone, so the other audio stays put.
const CALL_DUCK_VOLUME = Number(process.env.DANTE_TTS_CALL_VOLUME ?? "0.2");
// Multichannel Out is a stacked device: the same stream is copied to the Dante
// USB module and the local USB PnP speakers. During a call the line goes to
// Dante only, attenuated. The PnP beside the mic gets nothing.
const CALL_DANTE_DEVICE = process.env.DANTE_TTS_CALL_DEVICE || "Dante USB I/O Module";
const CALL_OMIT_DEVICES = ["USB PnP Audio Device", "Multichannel Out"];

// ── Voice mapping ───────────────────────────────────────────────
// Map agent names to Qwen3 voices. Falls back to DEFAULT_VOICE.

const AGENT_VOICE_MAP: Record<string, string> = {
  // Primary voices
  aurelia: "aurelia",
  tinkerbelle: "tinkerbelle",
  cybill: "cybill", // resolves through Qwen's cybill_ref symlink (→ ava voice)
  // Role-based voices
  will: "will",
  researcher: "researcher",
  analyst: "analyst",
  // Named agent voices
  vera: "vera",
  priya: "priya",
  ava: "ava",
  remy: "remy",
  marcus: "marcus",
  johannes: "johannes",
  // Personal voices
  benjamin: "benjamin",
  george: "george",
  roger: "roger",
  sarah: "sarah",
};

// ── State ───────────────────────────────────────────────────────

interface QueueItem {
  id: string;
  text: string;
  voice: string;
  priority: number;
  agent?: string;
  createdAt: number;
}

const playQueue: QueueItem[] = [];
let isPlaying = false;
let currentItem: QueueItem | null = null;
let totalPlayed = 0;
let qwenHealthy = false;

// Ensure temp directory exists
const fs = require("fs");
fs.mkdirSync(TEMP_DIR, { recursive: true });

// ── Qwen3-TTS ───────────────────────────────────────────────────

function resolveVoice(voice?: string, agent?: string): string {
  // If an explicit voice name is given, use it directly
  if (voice && AGENT_VOICE_MAP[voice]) return voice;
  // Map agent name to voice
  if (agent && AGENT_VOICE_MAP[agent]) return AGENT_VOICE_MAP[agent];
  return DEFAULT_VOICE;
}


// ── Pronunciation Dictionary ────────────────────────────────────
// Loads word-boundary substitutions from the PAI pronunciation file.
// Ensures proper TTS pronunciation of acronyms and project names.
import { readFileSync as _readFileSync, existsSync as _existsSync } from "fs";
import { join as _join } from "path";
import { homedir as _homedir } from "os";

let _pronunciations: Record<string, string> = {};
try {
  const _pronPath = _join(_homedir(), ".claude", "skills", "CORE", "USER", "pronunciations.json");
  if (_existsSync(_pronPath)) {
    _pronunciations = JSON.parse(_readFileSync(_pronPath, "utf-8"));
    console.log(`[TTS] Loaded ${Object.keys(_pronunciations).length} pronunciation(s)`);
  }
} catch (e) {
  console.warn("[TTS] Failed to load pronunciations:", e);
}

function applyPronunciations(text: string): string {
  let result = text;
  for (const [term, phonetic] of Object.entries(_pronunciations)) {
    const regex = new RegExp(`\\b${term}\\b`, "gi");
    result = result.replace(regex, phonetic);
  }
  return result;
}

async function synthesize(text: string, voice: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TTS_TIMEOUT_MS);

  try {
    const response = await fetch(`${QWEN_TTS_URL}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: applyPronunciations(text), voice }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const err = await response.text().catch(() => "");
      throw new Error(`Qwen TTS error (${response.status}): ${err}`);
    }

    const buffer = await response.arrayBuffer();
    const filename = `${TEMP_DIR}/speak-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`;
    fs.writeFileSync(filename, Buffer.from(buffer));
    return filename;
  } finally {
    clearTimeout(timer);
  }
}

// ── Call mic ────────────────────────────────────────────────────
// A handed-off iPhone call and a Mac meeting both open a real capture
// device. The BRIO is the mic Plato uses for that handoff. Virtual devices
// (Dante, NDI, Steam) are ignored inside audio-route.

function routeProbe(command: string): { busy: boolean; detail: string } {
  try {
    if (!fs.existsSync(AUDIO_ROUTE)) {
      return { busy: false, detail: "audio-route missing" };
    }
    const proc = Bun.spawnSync([AUDIO_ROUTE, command], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      return { busy: false, detail: `${command} probe failed` };
    }
    const out = Buffer.from(proc.stdout).toString("utf-8").trim();
    if (out.startsWith("busy")) {
      return { busy: true, detail: out.split("\t")[1] || command };
    }
    return { busy: false, detail: "idle" };
  } catch {
    return { busy: false, detail: `${command} probe error` };
  }
}

function callMic(): { busy: boolean; detail: string } {
  return routeProbe("mic");
}

// Apps other than our own players that currently have an output stream.
// afplay and audio-route are excluded inside audio-route, so a TTS line
// does not duck itself.
function otherOutput(): { busy: boolean; detail: string } {
  return routeProbe("others");
}

// ── Playback ────────────────────────────────────────────────────

async function playFile(filepath: string): Promise<void> {
  const call = callMic();
  if (call.busy) {
    // Do not switch the default output. The call is using it.
    // Do not play the stacked device: that would put the line on the local PnP.
    if (CALL_OMIT_DEVICES.includes(CALL_DANTE_DEVICE)) {
      console.warn(
        `[TTS] Call sink "${CALL_DANTE_DEVICE}" includes the local speakers; suppressing this line`
      );
      try {
        fs.unlinkSync(filepath);
      } catch {}
      return;
    }
    console.log(
      `[TTS] Call mic in use (${call.detail}); ${CALL_DANTE_DEVICE} at ${CALL_DUCK_VOLUME}; USB PnP Audio Device omitted`
    );
    try {
      const proc = Bun.spawn(
        [AUDIO_ROUTE, "play", filepath, CALL_DANTE_DEVICE, String(CALL_DUCK_VOLUME)],
        { stdout: "pipe", stderr: "pipe" },
      );
      const code = await proc.exited;
      const errText = (await new Response(proc.stderr).text()).trim();
      if (errText) console.log(`[TTS] ${errText}`);
      if (code !== 0) {
        console.warn(
          `[TTS] Ducked playback failed (${code}): ${errText}; left the call's output device alone`
        );
      }
    } finally {
      try {
        fs.unlinkSync(filepath);
      } catch {}
    }
    return;
  }

  // No open call mic. Play the stacked output at full gain. The player
  // itself drops to a floor while local speech or the Meet caller is audible.
  console.log(
    `[TTS] ${DANTE_OUTPUT_DEVICE} at full gain; speech ducks under the line`
  );
  try {
    const proc = Bun.spawn(
      [AUDIO_ROUTE, "play", filepath, DANTE_OUTPUT_DEVICE, "1"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const code = await proc.exited;
    const errText = (await new Response(proc.stderr).text()).trim();
    if (errText) console.log(`[TTS] ${errText}`);
    if (code !== 0) {
      console.warn(`[TTS] Routed playback failed (${code}); afplay on the current output`);
      const fallback = Bun.spawn(["afplay", filepath], { stdout: "pipe", stderr: "pipe" });
      await fallback.exited;
    }
  } finally {
    try {
      fs.unlinkSync(filepath);
    } catch {}
  }
}

async function processQueue(): Promise<void> {
  if (isPlaying || playQueue.length === 0) return;

  isPlaying = true;
  currentItem = playQueue.shift()!;

  try {
    console.log(
      `[TTS] Playing: "${currentItem.text.substring(0, 60)}..." (voice: ${currentItem.voice}, agent: ${currentItem.agent || "unknown"})`
    );
    const filepath = await synthesize(currentItem.text, currentItem.voice);
    await playFile(filepath);
    totalPlayed++;
  } catch (error) {
    console.error(`[TTS] Playback error: ${error}`);
  } finally {
    currentItem = null;
    isPlaying = false;
    // Process next item
    if (playQueue.length > 0) {
      processQueue();
    }
  }
}

// ── Health probe for Qwen server ────────────────────────────────

async function probeQwen(): Promise<boolean> {
  try {
    const res = await fetch(`${QWEN_TTS_URL}/health`, {
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    return data.status === "healthy";
  } catch {
    return false;
  }
}

// ── Auth ────────────────────────────────────────────────────────

function checkAuth(req: Request): boolean {
  // Local hooks run on the same machine and don't attach bearer tokens.
  const host = (req.headers.get("host") || "").toLowerCase();
  if (
    host.startsWith("localhost:") ||
    host.startsWith("127.0.0.1:") ||
    host.startsWith("[::1]:")
  ) {
    return true;
  }
  if (!API_TOKEN) return true;
  const auth = req.headers.get("Authorization");
  return auth === `Bearer ${API_TOKEN}`;
}

// ── Server ──────────────────────────────────────────────────────

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    // Health check
    if (url.pathname === "/health") {
      return Response.json({
        status: qwenHealthy ? "ok" : "degraded",
        service: "dante-tts",
        backend: "qwen3-tts",
        backendUrl: QWEN_TTS_URL,
        backendHealthy: qwenHealthy,
        playing: isPlaying,
        queueDepth: playQueue.length,
        totalPlayed,
      });
    }

    // Auth check for all other routes
    if (!checkAuth(req)) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Status
    if (url.pathname === "/status") {
      return Response.json({
        playing: isPlaying,
        current: currentItem
          ? {
              text: currentItem.text.substring(0, 100),
              voice: currentItem.voice,
              agent: currentItem.agent,
            }
          : null,
        queueDepth: playQueue.length,
        queue: playQueue.map((q) => ({
          id: q.id,
          text: q.text.substring(0, 60),
          voice: q.voice,
          agent: q.agent,
          priority: q.priority,
        })),
        totalPlayed,
        callMic: callMic(),
        otherOutput: otherOutput(),
        callDuckVolume: CALL_DUCK_VOLUME,
        callSink: CALL_DANTE_DEVICE,
        callOmits: "USB PnP Audio Device",
        mediaDuck:
          "off until System Audio Recording is allowed. A browser that has the mic open stays full either way.",
      });
    }

    // List voices
    if (url.pathname === "/voices") {
      return Response.json({
        default: DEFAULT_VOICE,
        backend: "qwen3-tts",
        voices: Object.keys(AGENT_VOICE_MAP),
      });
    }

    // Speak immediately (synthesize + play, blocks until done)
    if (req.method === "POST" && url.pathname === "/speak") {
      const body = await req.json().catch(() => null);
      if (!body?.text) {
        return Response.json({ error: "text is required" }, { status: 400 });
      }
      if (body.text.length > MAX_TEXT_LENGTH) {
        return Response.json(
          { error: `text exceeds max length (${MAX_TEXT_LENGTH})` },
          { status: 400 }
        );
      }

      try {
        const voice = resolveVoice(body.voice, body.agent);
        const filepath = await synthesize(body.text, voice);
        await playFile(filepath);
        totalPlayed++;

        return Response.json({
          ok: true,
          text: body.text,
          voice,
          agent: body.agent,
        });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 }
        );
      }
    }

    // Synthesize and RETURN the audio bytes (no local playback).
    // Used by aurelia-voice (Slack upload) so the pronunciation dictionary is
    // applied to uploaded audio too — same path as locally-spoken speech.
    if (req.method === "POST" && url.pathname === "/tts") {
      const body = await req.json().catch(() => null);
      if (!body?.text) {
        return Response.json({ error: "text is required" }, { status: 400 });
      }
      if (body.text.length > MAX_TEXT_LENGTH) {
        return Response.json(
          { error: `text exceeds max length (${MAX_TEXT_LENGTH})` },
          { status: 400 }
        );
      }
      try {
        const voice = resolveVoice(body.voice, body.agent);
        // synthesize() applies pronunciations before calling Qwen.
        const filepath = await synthesize(body.text, voice);
        const audio = fs.readFileSync(filepath);
        try { fs.unlinkSync(filepath); } catch {}
        return new Response(audio, {
          status: 200,
          headers: { "Content-Type": "audio/wav" },
        });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 }
        );
      }
    }

    // Compatibility endpoint for existing PAI hooks (title/message payload)
    if (req.method === "POST" && url.pathname === "/notify") {
      const body = await req.json().catch(() => null);
      const text = body?.message;

      if (!text || typeof text !== "string") {
        return Response.json({ error: "message is required" }, { status: 400 });
      }
      if (text.length > MAX_TEXT_LENGTH) {
        return Response.json(
          { error: `message exceeds max length (${MAX_TEXT_LENGTH})` },
          { status: 400 }
        );
      }

      // Hooks may send voice_id or voice_name; both are treated as voice selectors.
      const requestedVoice =
        typeof body.voice === "string"
          ? body.voice
          : typeof body.voice_name === "string"
            ? body.voice_name
            : typeof body.voice_id === "string"
              ? body.voice_id
              : undefined;
      const voice = resolveVoice(requestedVoice, body.agent);

      // Use queue by default to prevent overlapping speech from concurrent hooks.
      const queue = body.queue !== false;
      if (queue) {
        const item: QueueItem = {
          id: crypto.randomUUID(),
          text,
          voice,
          priority: body.priority || 0,
          agent: body.agent,
          createdAt: Date.now(),
        };

        const insertIdx = playQueue.findIndex((q) => q.priority < item.priority);
        if (insertIdx === -1) {
          playQueue.push(item);
        } else {
          playQueue.splice(insertIdx, 0, item);
        }
        processQueue();

        return Response.json({
          status: "success",
          message: "Notification queued",
          id: item.id,
          queueDepth: playQueue.length,
          voice,
        });
      }

      try {
        const filepath = await synthesize(text, voice);
        await playFile(filepath);
        totalPlayed++;
        return Response.json({
          status: "success",
          message: "Notification spoken",
          voice,
        });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 }
        );
      }
    }

    // Queue speech (non-blocking, sequential playback)
    if (req.method === "POST" && url.pathname === "/speak/queue") {
      const body = await req.json().catch(() => null);
      if (!body?.text) {
        return Response.json({ error: "text is required" }, { status: 400 });
      }
      if (body.text.length > MAX_TEXT_LENGTH) {
        return Response.json(
          { error: `text exceeds max length (${MAX_TEXT_LENGTH})` },
          { status: 400 }
        );
      }

      const voice = resolveVoice(body.voice, body.agent);
      const item: QueueItem = {
        id: crypto.randomUUID(),
        text: body.text,
        voice,
        priority: body.priority || 0,
        agent: body.agent,
        createdAt: Date.now(),
      };

      // Insert by priority (higher = sooner)
      const insertIdx = playQueue.findIndex((q) => q.priority < item.priority);
      if (insertIdx === -1) {
        playQueue.push(item);
      } else {
        playQueue.splice(insertIdx, 0, item);
      }

      // Kick off processing
      processQueue();

      return Response.json({
        ok: true,
        queued: true,
        id: item.id,
        position: playQueue.findIndex((q) => q.id === item.id) + 1,
        queueDepth: playQueue.length,
      });
    }

    // Clear queue
    if (req.method === "DELETE" && url.pathname === "/speak/queue") {
      const cleared = playQueue.length;
      playQueue.length = 0;
      return Response.json({ ok: true, cleared });
    }

    return Response.json({ error: "Not Found" }, { status: 404 });
  },
});

// ── Startup ─────────────────────────────────────────────────────

// Probe Qwen on startup and periodically
(async () => {
  qwenHealthy = await probeQwen();
  console.log(`🔊 Dante TTS Gateway listening on port ${PORT}`);
  console.log(`   Backend: Qwen3-TTS @ ${QWEN_TTS_URL}`);
  console.log(`   Backend status: ${qwenHealthy ? "✅ healthy" : "❌ unreachable"}`);
  console.log(`   Default voice: ${DEFAULT_VOICE}`);
  console.log(`   Auth: ${API_TOKEN ? "enabled" : "open (no token)"}`);
  console.log(`   Temp: ${TEMP_DIR}`);
  console.log(`   Dante output device: ${DANTE_OUTPUT_DEVICE}`);
  console.log(`   Call duck: ${CALL_DUCK_VOLUME} on ${CALL_DANTE_DEVICE}; omits USB PnP Audio Device`);
  console.log(`   Speech ducks TTS to 0.05 while someone is talking`);
  console.log(
    `   Media duck is off until System Audio Recording is allowed for audio-route. A browser with the mic open stays full`
  );
})();

// Re-probe every 60s
setInterval(async () => {
  qwenHealthy = await probeQwen();
}, 60_000);
