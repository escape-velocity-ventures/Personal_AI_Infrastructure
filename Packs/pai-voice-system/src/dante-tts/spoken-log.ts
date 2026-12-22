/**
 * Spoken-line log for the house TTS gateway.
 *
 * Every line the gateway is asked to speak becomes one record: when it
 * arrived, which host sent it, which persona asked for it, what was said and
 * what happened to it. Records live in a ring of the most recent N (for the
 * live page) and are appended to a JSONL file once their outcome is known.
 *
 * Nothing in here may break speech. Every file and DNS operation is caught.
 */

import { appendFileSync, existsSync, mkdirSync, openSync, readSync, closeSync, renameSync, statSync } from "fs";
import { dirname } from "path";
import { hostname } from "os";
import { reverse } from "dns/promises";
import { timingSafeEqual } from "crypto";

// ── Types ───────────────────────────────────────────────────────

export type Outcome =
  | "queued"     // accepted, waiting behind other lines
  | "speaking"   // synthesis/playback in progress
  | "played"     // played on the house output at full gain
  | "ducked"     // played on Dante only, attenuated, because a call mic was hot
  | "fallback"   // routed playback failed; afplay on the default output succeeded
  | "suppressed" // deliberately not played (call in progress, unsafe sink)
  | "dropped"    // removed from the queue before it was spoken
  | "muted"      // house playback was muted: logged, never synthesised/played
  | "failed";    // synthesis or playback failed

export const FINAL_OUTCOMES: ReadonlySet<Outcome> = new Set([
  "played", "ducked", "fallback", "suppressed", "dropped", "muted", "failed",
]);

export interface SpokenLine {
  id: string;
  /** When the gateway accepted the request (ISO 8601). */
  ts: string;
  startedAt?: string;
  endedAt?: string;
  /** Originating host, short name where it could be resolved. */
  host: string;
  /**
   * How `host` was established. "declared" is the sender's own claim (the
   * Macs have no PTR records); `ip` is always the socket address beside it.
   */
  hostSource: "local" | "declared" | "rdns" | "ip";
  ip: string;
  /** The identity the caller asked for, before voice mapping. */
  persona: string;
  /**
   * The sending session's tb-voice address (TB_VOICE_SESSION, else the tmux
   * pane id, e.g. "%3"), when the sender supplied one. Distinguishes several
   * live sessions of one persona on one host: `tb-voice dispatch
   * "<Persona>#<session>, …"` reaches exactly this one.
   */
  session?: string;
  /** The voice actually used. */
  voice: string;
  endpoint: string;
  /**
   * What the agent said: the sender's `original` when supplied (before the
   * hook's prosody markers and the pronunciation dictionary), else the
   * payload as received.
   */
  text: string;
  /** The payload actually handed to TTS, when it differs from `text`. */
  spoken?: string;
  outcome: Outcome;
  error?: string;
}

export type LogEvent =
  | { type: "line"; line: SpokenLine }
  | { type: "update"; line: SpokenLine };

// ── Network classification ──────────────────────────────────────

/** Strip the IPv4-mapped IPv6 prefix and any zone id. */
export function normalizeIp(ip: string): string {
  let s = (ip || "").trim().toLowerCase();
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  if (s.startsWith("::ffff:") && s.includes(".")) s = s.slice(7);
  return s;
}

function ipv4Octets(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

export function isLoopback(ip: string): boolean {
  const s = normalizeIp(ip);
  if (s === "::1") return true;
  const o = ipv4Octets(s);
  return o !== null && o[0] === 127;
}

/** Loopback, RFC 1918, link-local, or IPv6 unique-local / link-local. */
export function isPrivateLan(ip: string): boolean {
  const s = normalizeIp(ip);
  if (!s) return false;
  if (isLoopback(s)) return true;
  const o = ipv4Octets(s);
  if (o) {
    if (o[0] === 10) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 169 && o[1] === 254) return true;
    return false;
  }
  if (!s.includes(":")) return false;
  const first = parseInt(s.split(":")[0] || "0", 16);
  if (Number.isNaN(first)) return false;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  return false;
}

/**
 * Headers that mean the request reached us through a proxy or tunnel, so the
 * socket address is the proxy's, not the viewer's. cloudflared connects from
 * localhost and sets cf-connecting-ip; a LAN-only route must refuse those.
 */
export const FORWARDING_HEADERS = [
  "cf-connecting-ip",
  "cf-ray",
  "cf-access-jwt-assertion",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "forwarded",
] as const;

/** True only for a request made directly from the LAN, not via any proxy. */
export function isLanDirect(ip: string, headers: Headers): boolean {
  if (!isPrivateLan(ip)) return false;
  return FORWARDING_HEADERS.every((h) => !headers.has(h));
}

/**
 * The hostname part of a Host header: lowercased, port and IPv6 brackets
 * removed, trailing dot dropped. "" when absent or malformed.
 */
export function parseHostHeader(value: string | null): string {
  const s = (value || "").trim().toLowerCase();
  if (!s) return "";
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end === -1) return "";
    const rest = s.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return "";
    return s.slice(1, end);
  }
  const colon = s.lastIndexOf(":");
  const name = colon === -1 ? s : s.slice(0, colon);
  if (colon !== -1 && !/^\d{1,5}$/.test(s.slice(colon + 1))) return "";
  if (name.includes(":")) return ""; // bare IPv6 without brackets is not a valid Host
  return name.replace(/\.$/, "");
}

/**
 * Every name and address by which this machine may legitimately be asked for.
 * A browser sends the name it resolved, so a DNS-rebinding page arrives with
 * its own domain in Host; anything outside this set is not us.
 */
export function ownHostNames(fullHostname: string, interfaceAddresses: string[]): Set<string> {
  const names = new Set<string>(["localhost", "127.0.0.1", "::1"]);
  const full = (fullHostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (full) {
    names.add(full);
    const short = shortHost(full);
    names.add(short);
    names.add(`${short}.local`);
  }
  for (const a of interfaceAddresses) {
    const n = normalizeIp(a);
    if (n) names.add(n);
  }
  return names;
}

export function isOwnHost(hostHeader: string | null, names: Set<string>): boolean {
  const h = parseHostHeader(hostHeader);
  return h !== "" && names.has(normalizeIp(h));
}

/**
 * A read of the LAN-only log routes: direct from the LAN, and addressed to
 * one of our own names (refuses DNS rebinding).
 */
export function isLanPageRequest(ip: string, headers: Headers, names: Set<string>): boolean {
  return isLanDirect(ip, headers) && isOwnHost(headers.get("host"), names);
}

/**
 * A hook on this machine, which may skip the token: loopback socket, no proxy
 * headers, addressed to our own name, and no Origin. Hooks (bun, curl) send
 * no Origin; every browser POST does, so a web page open on this machine
 * cannot use the loopback exemption.
 */
/**
 * The log page itself making a request: a LAN page request whose Origin is
 * exactly this page's own origin (scheme + host + port). A cross-site page
 * cannot forge Origin, and a DNS-rebinding page fails isOwnHost first.
 */
export function isSameOriginPageRequest(ip: string, headers: Headers, names: Set<string>): boolean {
  if (!isLanPageRequest(ip, headers, names)) return false;
  const origin = headers.get("origin");
  const host = (headers.get("host") || "").toLowerCase();
  if (!origin || !host) return false;
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && u.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export function isLocalHookRequest(ip: string, headers: Headers, names: Set<string>): boolean {
  return isLoopback(ip) && isLanPageRequest(ip, headers, names) && !headers.has("origin");
}

/** Constant-time bearer token check. An empty expected token never matches. */
export function bearerMatches(authorization: string | null, token: string): boolean {
  if (!token || !authorization) return false;
  const a = Buffer.from(authorization);
  const b = Buffer.from(`Bearer ${token}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── Attribution ─────────────────────────────────────────────────

const PERSONA_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

/**
 * The identity a caller asked to speak as, before any voice mapping. The
 * mapping falls back to the default voice for names it does not know, so
 * logging the resolved voice would relabel every unknown persona as the
 * default one. `voice_id` is deliberately excluded: it carries ElevenLabs
 * UUIDs, not names.
 */
const SESSION_RE = /^[A-Za-z0-9%][A-Za-z0-9%#@._:-]{0,63}$/;

/**
 * The sender's tb-voice session address (`session` field), or undefined.
 * Pane ids look like "%3"; TB_VOICE_SESSION may be any short token.
 */
export function requestedSession(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const v = (body as Record<string, unknown>).session;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return SESSION_RE.test(s) ? s : undefined;
}

/**
 * The sender's untransformed message (`original` field), or undefined.
 * Display only: it is never spoken, so it is length-capped, not sanitised
 * (the page renders it with textContent).
 */
export function requestedOriginal(body: unknown, maxLength = 5000): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const v = (body as Record<string, unknown>).original;
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s && s.length <= maxLength ? s : undefined;
}

export function requestedPersona(body: unknown): string {
  if (!body || typeof body !== "object") return "unknown";
  const b = body as Record<string, unknown>;
  for (const key of ["agent", "persona", "voice", "voice_name"]) {
    const v = b[key];
    if (typeof v !== "string") continue;
    const s = v.trim().toLowerCase();
    if (PERSONA_RE.test(s)) return s;
  }
  return "unknown";
}

export function shortHost(name: string): string {
  const s = (name || "").trim().replace(/\.$/, "");
  const dot = s.indexOf(".");
  return (dot === -1 ? s : s.slice(0, dot)).toLowerCase();
}

const HOST_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The sender's self-declared host (`host` field), short form, or "". */
export function declaredHost(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const v = (body as Record<string, unknown>).host;
  if (typeof v !== "string") return "";
  const s = shortHost(v);
  return HOST_RE.test(s) ? s : "";
}

type Reverser = (ip: string) => Promise<string[]>;

export class HostResolver {
  private cache = new Map<string, { host: string; source: SpokenLine["hostSource"]; at: number }>();

  constructor(
    private readonly localName: string = shortHost(hostname()),
    private readonly rev: Reverser = reverse,
    private readonly ttlMs = 10 * 60_000,
    private readonly timeoutMs = 750,
  ) {}

  async resolve(rawIp: string, declared = ""): Promise<{ host: string; source: SpokenLine["hostSource"] }> {
    const ip = normalizeIp(rawIp);
    // Loopback is a fact about the socket; it outranks any claim.
    if (ip && isLoopback(ip)) return { host: this.localName, source: "local" };
    if (declared) return { host: declared, source: "declared" };
    if (!ip) return { host: "unknown", source: "ip" };

    const hit = this.cache.get(ip);
    if (hit && Date.now() - hit.at < this.ttlMs) return { host: hit.host, source: hit.source };

    let host = ip;
    let source: SpokenLine["hostSource"] = "ip";
    try {
      const names = await Promise.race([
        this.rev(ip),
        new Promise<string[]>((_, reject) => setTimeout(() => reject(new Error("timeout")), this.timeoutMs)),
      ]);
      const name = names.map(shortHost).find(Boolean);
      if (name) {
        host = name;
        source = "rdns";
      }
    } catch {
      // No PTR record or slow DNS: the IP is still an honest answer.
    }
    this.cache.set(ip, { host, source, at: Date.now() });
    return { host, source };
  }
}

// ── The log ─────────────────────────────────────────────────────

export interface SpokenLogOptions {
  path: string;
  capacity?: number;
  maxBytes?: number;
  now?: () => Date;
}

export class SpokenLog {
  readonly path: string;
  readonly capacity: number;
  readonly maxBytes: number;
  private readonly now: () => Date;
  private ring: SpokenLine[] = [];
  private listeners = new Set<(e: LogEvent) => void>();

  constructor(opts: SpokenLogOptions) {
    this.path = opts.path;
    this.capacity = opts.capacity ?? 50;
    this.maxBytes = opts.maxBytes ?? 20 * 1024 * 1024;
    this.now = opts.now ?? (() => new Date());
    try {
      mkdirSync(dirname(this.path), { recursive: true });
    } catch (e) {
      console.warn(`[spoken-log] cannot create ${dirname(this.path)}: ${e}`);
    }
  }

  /** Most recent lines, oldest first. */
  recent(): SpokenLine[] {
    return this.ring.map((l) => ({ ...l }));
  }

  subscribe(fn: (e: LogEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Record a newly accepted line. */
  begin(fields: Omit<SpokenLine, "id" | "ts" | "outcome"> & { outcome?: "queued" | "speaking" }): SpokenLine {
    const ts = this.now().toISOString();
    const outcome = fields.outcome ?? "speaking";
    const line: SpokenLine = {
      ...fields,
      id: crypto.randomUUID(),
      ts,
      outcome,
      ...(outcome === "speaking" ? { startedAt: ts } : {}),
    };
    this.ring.push(line);
    while (this.ring.length > this.capacity) this.ring.shift();
    this.emit({ type: "line", line: { ...line } });
    return line;
  }

  /** Mark a queued line as now being spoken. */
  start(line: SpokenLine): void {
    if (FINAL_OUTCOMES.has(line.outcome)) return;
    line.outcome = "speaking";
    line.startedAt = this.now().toISOString();
    this.emit({ type: "update", line: { ...line } });
  }

  /** Record the final outcome and persist the line. Idempotent. */
  finish(line: SpokenLine, outcome: Outcome, error?: string): void {
    if (FINAL_OUTCOMES.has(line.outcome)) return;
    if (!FINAL_OUTCOMES.has(outcome)) throw new Error(`not a final outcome: ${outcome}`);
    line.outcome = outcome;
    line.endedAt = this.now().toISOString();
    if (error) line.error = error.slice(0, 500);
    this.persist(line);
    this.emit({ type: "update", line: { ...line } });
  }

  /** Load the newest records from disk so a restart keeps the page populated. */
  seed(): number {
    try {
      if (!existsSync(this.path)) return 0;
      const size = statSync(this.path).size;
      const want = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(want);
      const fd = openSync(this.path, "r");
      try {
        readSync(fd, buf, 0, want, size - want);
      } finally {
        closeSync(fd);
      }
      let rows = buf.toString("utf-8").split("\n");
      if (want < size) rows = rows.slice(1); // first row is probably cut
      const parsed: SpokenLine[] = [];
      for (const row of rows) {
        if (!row.trim()) continue;
        try {
          const l = JSON.parse(row);
          if (l && typeof l.id === "string" && typeof l.text === "string") parsed.push(l);
        } catch {
          // a torn or foreign row; skip it rather than lose the rest
        }
      }
      this.ring = parsed.slice(-this.capacity);
      return this.ring.length;
    } catch (e) {
      console.warn(`[spoken-log] seed from ${this.path} failed: ${e}`);
      return 0;
    }
  }

  private persist(line: SpokenLine): void {
    try {
      if (existsSync(this.path) && statSync(this.path).size >= this.maxBytes) {
        renameSync(this.path, `${this.path}.1`);
      }
      appendFileSync(this.path, JSON.stringify(line) + "\n");
    } catch (e) {
      console.warn(`[spoken-log] append to ${this.path} failed: ${e}`);
    }
  }

  private emit(e: LogEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        // a dead subscriber must not stop the others
      }
    }
  }
}

// ── Server-sent events ──────────────────────────────────────────

const encoder = new TextEncoder();

export function sseFrame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * A text/event-stream that sends the current snapshot, then every change.
 * A comment line every `heartbeatMs` keeps idle proxies and timers from
 * closing it.
 */
export interface SseExtra<T> {
  event: string;
  current: () => T;
  subscribe: (fn: (v: T) => void) => () => void;
}

export function sseResponse(log: SpokenLog, heartbeatMs = 15_000, extra?: SseExtra<unknown>): Response {
  let unsubscribe: (() => void) | null = null;
  let unsubscribeExtra: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const cleanup = () => {
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeExtra?.();
    unsubscribeExtra = null;
    if (timer) clearInterval(timer);
    timer = null;
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
        } catch {
          cleanup();
        }
      };
      send(sseFrame("snapshot", log.recent()));
      unsubscribe = log.subscribe((e) => send(sseFrame(e.type, e.line)));
      if (extra) {
        send(sseFrame(extra.event, extra.current()));
        unsubscribeExtra = extra.subscribe((v) => send(sseFrame(extra.event, v)));
      }
      timer = setInterval(() => send(encoder.encode(": keepalive\n\n")), heartbeatMs);
    },
    cancel: cleanup,
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    },
  });
}
