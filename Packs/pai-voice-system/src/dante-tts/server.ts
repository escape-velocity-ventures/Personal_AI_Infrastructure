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
 *
 * Spoken-line log (LAN only, no token; refused through any proxy or tunnel,
 * and unless Host is one of this machine's own names — no DNS rebinding):
 *   GET  /lines        — live page of the last SPOKEN_LOG_CAPACITY lines
 *   GET  /lines/stream — server-sent events: snapshot, then line/update
 *   GET  /log          — the same lines as JSON
 */

import { linesPage } from "./lines-page";
import { MuteState } from "./mute";
import {
  HostResolver,
  SpokenLog,
  bearerMatches,
  declaredHost,
  isLanPageRequest,
  isLocalHookRequest,
  isSameOriginPageRequest,
  ownHostNames,
  requestedPersona,
  requestedSession,
  requestedOriginal,
  shortHost,
  sseResponse,
  type Outcome,
  type SpokenLine,
} from "./spoken-log";
import { hostname as _hostname, networkInterfaces as _networkInterfaces } from "os";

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
// Built from audio-route.swift beside this file (see README).
const AUDIO_ROUTE = process.env.AUDIO_ROUTE_BIN || `${import.meta.dir}/audio-route`;
// Utterance gain while a call mic is hot, or while some other app is playing.
// Leaves the Dante zone volume alone, so the other audio stays put.
const CALL_DUCK_VOLUME = Number(process.env.DANTE_TTS_CALL_VOLUME ?? "0.2");
// Multichannel Out is a stacked device: the same stream is copied to the Dante
// USB module and the local USB PnP speakers. During a call the line goes to
// Dante only, attenuated. The PnP beside the mic gets nothing.
const CALL_DANTE_DEVICE = process.env.DANTE_TTS_CALL_DEVICE || "Dante USB I/O Module";
const CALL_OMIT_DEVICES = ["USB PnP Audio Device", "Multichannel Out"];
// Durable, not /tmp: a reboot must not erase who said what.
const SPOKEN_LOG_PATH = process.env.SPOKEN_LOG_PATH
  || `${process.env.HOME || "/tmp"}/Library/Logs/dante-tts/spoken-lines.jsonl`;
const SPOKEN_LOG_CAPACITY = Math.max(1, parseInt(process.env.SPOKEN_LOG_CAPACITY || "50") || 50);
// Mute state survives a restart (a call may outlast a gateway restart).
const MUTE_STATE_PATH = process.env.MUTE_STATE_PATH
  || `${SPOKEN_LOG_PATH.replace(/\/[^/]*$/, "")}/mute.json`;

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
  line: SpokenLine;
}

const playQueue: QueueItem[] = [];
let isPlaying = false;
let currentItem: QueueItem | null = null;
let totalPlayed = 0;
let qwenHealthy = false;

const spokenLog = new SpokenLog({ path: SPOKEN_LOG_PATH, capacity: SPOKEN_LOG_CAPACITY });
const seeded = spokenLog.seed();
const hostResolver = new HostResolver();
const mute = new MuteState(MUTE_STATE_PATH);

// The player process for the line being played now, so muting can stop it.
let activePlayer: { kill(): void } | null = null;
let interruptedByMute = false;
mute.subscribe((s) => {
  if (s.muted && activePlayer) {
    interruptedByMute = true;
    try {
      activePlayer.kill();
    } catch {}
  }
});

/** Record a line the moment it is accepted, attributed to its sender. */
async function beginLine(
  ip: string,
  endpoint: string,
  body: unknown,
  text: string,
  voice: string,
  outcome: "queued" | "speaking",
): Promise<SpokenLine> {
  const { host, source } = await hostResolver.resolve(ip, declaredHost(body));
  // Show what the agent said, not the rewritten TTS payload.
  const original = requestedOriginal(body, MAX_TEXT_LENGTH);
  return spokenLog.begin({
    ...(original && original !== text ? { spoken: text } : {}),
    host,
    hostSource: source,
    ip,
    persona: requestedPersona(body),
    session: requestedSession(body),
    voice,
    endpoint,
    text: original ?? text,
    outcome,
  });
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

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

interface PlayResult {
  outcome: Extract<Outcome, "played" | "ducked" | "fallback" | "suppressed" | "muted" | "failed">;
  error?: string;
}

/** Run one player process; returns its exit code, or "muted" if mute stopped it. */
async function runPlayer(argv: string[]): Promise<{ code: number; err: string } | "muted"> {
  interruptedByMute = false;
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  activePlayer = proc;
  try {
    const code = await proc.exited;
    const err = (await new Response(proc.stderr).text()).trim();
    if (interruptedByMute) return "muted";
    return { code, err };
  } finally {
    activePlayer = null;
    interruptedByMute = false;
  }
}

/**
 * Speak one line unless the house is muted. Checked before synthesis and
 * again before playback, so a mute that lands mid-synthesis still wins.
 */
async function speakLine(text: string, voice: string): Promise<PlayResult> {
  if (mute.isMuted()) return { outcome: "muted" };
  const filepath = await synthesize(text, voice);
  if (mute.isMuted()) {
    try {
      fs.unlinkSync(filepath);
    } catch {}
    return { outcome: "muted" };
  }
  return playFile(filepath);
}

async function playFile(filepath: string): Promise<PlayResult> {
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
      return { outcome: "suppressed", error: `call in progress (${call.detail}); sink includes local speakers` };
    }
    console.log(
      `[TTS] Call mic in use (${call.detail}); ${CALL_DANTE_DEVICE} at ${CALL_DUCK_VOLUME}; USB PnP Audio Device omitted`
    );
    try {
      const r = await runPlayer([AUDIO_ROUTE, "play", filepath, CALL_DANTE_DEVICE, String(CALL_DUCK_VOLUME)]);
      if (r === "muted") return { outcome: "muted", error: "stopped by mute" };
      const { code, err: errText } = r;
      if (errText) console.log(`[TTS] ${errText}`);
      if (code !== 0) {
        console.warn(
          `[TTS] Ducked playback failed (${code}): ${errText}; left the call's output device alone`
        );
        return { outcome: "failed", error: `ducked playback exit ${code}: ${errText}` };
      }
      return { outcome: "ducked" };
    } finally {
      try {
        fs.unlinkSync(filepath);
      } catch {}
    }
  }

  // No open call mic. Play the stacked output at full gain. The player
  // itself drops to a floor while local speech or the Meet caller is audible.
  console.log(
    `[TTS] ${DANTE_OUTPUT_DEVICE} at full gain; speech ducks under the line`
  );
  try {
    const r = await runPlayer([AUDIO_ROUTE, "play", filepath, DANTE_OUTPUT_DEVICE, "1"]);
    // Must come before the fallback: a killed player exits non-zero, and
    // afplay would otherwise replay the line the user just muted.
    if (r === "muted") return { outcome: "muted", error: "stopped by mute" };
    const { code, err: errText } = r;
    if (errText) console.log(`[TTS] ${errText}`);
    if (code !== 0) {
      console.warn(`[TTS] Routed playback failed (${code}); afplay on the current output`);
      if (mute.isMuted()) return { outcome: "muted" };
      const fb = await runPlayer(["afplay", filepath]);
      if (fb === "muted") return { outcome: "muted", error: "stopped by mute" };
      const fbCode = fb.code;
      if (fbCode !== 0) {
        return { outcome: "failed", error: `audio-route exit ${code}, afplay exit ${fbCode}` };
      }
      return { outcome: "fallback", error: `audio-route exit ${code}: ${errText}` };
    }
    return { outcome: "played" };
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

  const line = currentItem.line;
  try {
    console.log(
      `[TTS] Playing: "${currentItem.text.substring(0, 60)}..." (voice: ${currentItem.voice}, persona: ${line.persona}, host: ${line.host})`
    );
    spokenLog.start(line);
    const result = await speakLine(currentItem.text, currentItem.voice);
    spokenLog.finish(line, result.outcome, result.error);
    if (result.outcome !== "muted") totalPlayed++;
  } catch (error) {
    console.error(`[TTS] Playback error: ${error}`);
    spokenLog.finish(line, "failed", errText(error));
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

// Our own names and interface addresses, refreshed each minute (DHCP).
let _ownNames = { at: 0, names: new Set<string>() };
function ownNames(): Set<string> {
  if (Date.now() - _ownNames.at > 60_000) {
    const addrs = Object.values(_networkInterfaces()).flat().map((i) => i?.address ?? "").filter(Boolean);
    _ownNames = { at: Date.now(), names: ownHostNames(_hostname(), addrs) };
  }
  return _ownNames.names;
}

function checkAuth(req: Request, ip: string): boolean {
  // Local hooks on this machine don't attach bearer tokens. That exemption
  // needs ALL of: a loopback socket (not the Host header, which the client
  // chooses), no proxy headers (cloudflared connects from loopback too), a
  // Host that is one of our own names (refuses DNS rebinding), and no Origin
  // (a web page in this machine's browser always sends one).
  if (isLocalHookRequest(ip, req.headers, ownNames())) {
    return true;
  }
  // Fail closed: with no token configured, nothing but a local hook passes.
  return bearerMatches(req.headers.get("Authorization"), API_TOKEN);
}

// ── Server ──────────────────────────────────────────────────────

const GATEWAY_HOST = shortHost(_hostname());

Bun.serve({
  port: PORT,
  async fetch(req, server) {
    const url = new URL(req.url);
    const ip = server.requestIP(req)?.address ?? "";

    // Spoken-line log: read-only, LAN only, no token (a browser can't send
    // one). Refused outright when the request came through a proxy/tunnel.
    if (
      req.method === "GET" &&
      (url.pathname === "/lines" || url.pathname === "/lines/stream" || url.pathname === "/log")
    ) {
      if (!isLanPageRequest(ip, req.headers, ownNames())) {
        return Response.json({ error: "LAN only, addressed to this host" }, { status: 403 });
      }
      if (url.pathname === "/lines") {
        return new Response(linesPage(SPOKEN_LOG_CAPACITY, GATEWAY_HOST), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Security-Policy":
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
            "X-Frame-Options": "DENY",
          },
        });
      }
      if (url.pathname === "/lines/stream") {
        // An event stream is idle between lines; don't let the server's idle
        // timer close it (the stream also sends a keepalive comment).
        (server as any).timeout?.(req, 0);
        return sseResponse(spokenLog, 15_000, {
          event: "mute",
          current: () => mute.snapshot(),
          subscribe: (fn) => mute.subscribe(fn),
        });
      }
      return Response.json({ capacity: SPOKEN_LOG_CAPACITY, muted: mute.snapshot(), lines: spokenLog.recent() });
    }

    // Mute house playback. The page may toggle it (same-origin LAN request);
    // a local hook or a token holder may too. GET follows the read-route rule.
    if (url.pathname === "/mute") {
      const names = ownNames();
      if (req.method === "GET") {
        if (!isLanPageRequest(ip, req.headers, names) && !checkAuth(req, ip)) {
          return Response.json({ error: "LAN only, addressed to this host" }, { status: 403 });
        }
        return Response.json(mute.snapshot());
      }
      if (req.method === "POST") {
        const page = isSameOriginPageRequest(ip, req.headers, names);
        if (!page && !checkAuth(req, ip)) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        const body = await req.json().catch(() => null);
        if (!body || typeof body.muted !== "boolean") {
          return Response.json({ error: "body must be {muted: boolean, minutes?: number}" }, { status: 400 });
        }
        const by = page ? "page" : isLocalHookRequest(ip, req.headers, names) ? "local" : "token";
        const s = mute.set(body.muted, typeof body.minutes === "number" ? body.minutes : undefined, by);
        console.log(`[TTS] ${s.muted ? `MUTED${s.until ? ` until ${s.until}` : ""}` : "unmuted"} (by ${by})`);
        return Response.json(s);
      }
      return Response.json({ error: "Method Not Allowed" }, { status: 405 });
    }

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
        muted: mute.isMuted(),
      });
    }

    // Auth check for all other routes
    if (!checkAuth(req, ip)) {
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
        mute: mute.snapshot(),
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

      const voice = resolveVoice(body.voice, body.agent);
      const line = await beginLine(ip, "/speak", body, body.text, voice, "speaking");
      try {
        const result = await speakLine(body.text, voice);
        spokenLog.finish(line, result.outcome, result.error);
        if (result.outcome !== "muted") totalPlayed++;

        return Response.json({
          ok: true,
          text: body.text,
          voice,
          agent: body.agent,
          outcome: result.outcome,
        });
      } catch (error) {
        spokenLog.finish(line, "failed", errText(error));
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
          line: await beginLine(ip, "/notify", body, text, voice, "queued"),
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

      const line = await beginLine(ip, "/notify", body, text, voice, "speaking");
      try {
        const result = await speakLine(text, voice);
        spokenLog.finish(line, result.outcome, result.error);
        if (result.outcome !== "muted") totalPlayed++;
        return Response.json({
          status: "success",
          message: "Notification spoken",
          voice,
        });
      } catch (error) {
        spokenLog.finish(line, "failed", errText(error));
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
        line: await beginLine(ip, "/speak/queue", body, body.text, voice, "queued"),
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
      for (const q of playQueue) spokenLog.finish(q.line, "dropped", "queue cleared");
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
  console.log(
    `   Auth: ${API_TOKEN ? "enabled" : "NO TOKEN: only local hooks are accepted; every other caller gets 401"}`
  );
  console.log(`   Temp: ${TEMP_DIR}`);
  console.log(`   Dante output device: ${DANTE_OUTPUT_DEVICE}`);
  console.log(`   Spoken-line log: ${SPOKEN_LOG_PATH} (${seeded} restored; page at /lines, LAN only)`);
  const m = mute.snapshot();
  console.log(`   Mute: ${m.muted ? `MUTED since ${m.since}${m.until ? `, resumes ${m.until}` : ""}` : "off"} (${MUTE_STATE_PATH})`);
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
