import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  HostResolver,
  SpokenLog,
  declaredHost,
  isLanDirect,
  isLoopback,
  isPrivateLan,
  normalizeIp,
  requestedPersona,
  shortHost,
} from "./spoken-log";

const tmp = () => mkdtempSync(join(tmpdir(), "spoken-log-"));

// ── Network classification: executed truth table ────────────────

describe("isPrivateLan / isLoopback", () => {
  const rows: Array<[string, boolean, boolean]> = [
    // ip,                       lan,   loopback
    ["127.0.0.1",                true,  true],
    ["127.8.9.10",               true,  true],
    ["::1",                      true,  true],
    ["::ffff:127.0.0.1",         true,  true],
    ["10.0.0.5",                 true,  false],
    ["172.16.0.1",               true,  false],
    ["172.31.255.255",           true,  false],
    ["172.15.0.1",               false, false],
    ["172.32.0.1",               false, false],
    ["192.168.7.11",             true,  false],
    ["::ffff:192.168.4.20",      true,  false],
    ["169.254.1.1",              true,  false],
    ["fd12:3456::1",             true,  false],
    ["fc00::1",                  true,  false],
    ["fe80::1%en0",              true,  false],
    ["8.8.8.8",                  false, false],
    ["192.169.0.1",              false, false],
    ["2606:4700::1111",          false, false],
    ["",                         false, false],
    ["not-an-ip",                false, false],
    ["999.1.1.1",                false, false],
  ];
  for (const [ip, lan, loop] of rows) {
    test(`${ip || "(empty)"} → lan=${lan} loopback=${loop}`, () => {
      expect(isPrivateLan(ip)).toBe(lan);
      expect(isLoopback(ip)).toBe(loop);
    });
  }

  test("normalizeIp strips v4-mapped prefix and zone", () => {
    expect(normalizeIp("::FFFF:192.168.1.2")).toBe("192.168.1.2");
    expect(normalizeIp("fe80::1%en0")).toBe("fe80::1");
  });
});

describe("isLanDirect", () => {
  test("LAN address with no proxy headers is direct", () => {
    expect(isLanDirect("192.168.7.20", new Headers())).toBe(true);
  });
  test("loopback carrying a cloudflared header is NOT direct", () => {
    expect(isLanDirect("127.0.0.1", new Headers({ "cf-connecting-ip": "203.0.113.9" }))).toBe(false);
  });
  for (const h of ["x-forwarded-for", "forwarded", "x-real-ip", "cf-ray", "cf-access-jwt-assertion"]) {
    test(`${h} makes it not direct`, () => {
      expect(isLanDirect("10.0.0.2", new Headers({ [h]: "x" }))).toBe(false);
    });
  }
  test("public address is never direct", () => {
    expect(isLanDirect("8.8.8.8", new Headers())).toBe(false);
  });
});

// ── Attribution ─────────────────────────────────────────────────

describe("requestedPersona", () => {
  test("prefers agent, then persona, then voice, then voice_name", () => {
    expect(requestedPersona({ agent: "grok-bot", voice: "aurelia" })).toBe("grok-bot");
    expect(requestedPersona({ persona: "Cybill", voice: "aurelia" })).toBe("cybill");
    expect(requestedPersona({ voice: "tinkerbelle" })).toBe("tinkerbelle");
    expect(requestedPersona({ voice_name: "harmony" })).toBe("harmony");
  });
  test("keeps a persona the voice map doesn't know, instead of the default voice", () => {
    expect(requestedPersona({ voice: "harmony" })).toBe("harmony");
  });
  test("ignores ElevenLabs voice_id UUIDs and junk", () => {
    expect(requestedPersona({ voice_id: "odyUrTN5HMVKujvVAgWW" })).toBe("unknown");
    expect(requestedPersona({ agent: "<script>" , voice: "aurelia" })).toBe("aurelia");
    expect(requestedPersona(null)).toBe("unknown");
    expect(requestedPersona({ agent: 42 })).toBe("unknown");
  });
});

describe("HostResolver", () => {
  test("loopback is the local host, without DNS", async () => {
    let calls = 0;
    const r = new HostResolver("plato", async () => { calls++; return []; });
    expect(await r.resolve("::1")).toEqual({ host: "plato", source: "local" });
    expect(calls).toBe(0);
  });
  test("reverse DNS short name, cached", async () => {
    let calls = 0;
    const r = new HostResolver("plato", async () => { calls++; return ["scylla.lan.example.org."]; });
    expect(await r.resolve("::ffff:192.168.7.30")).toEqual({ host: "scylla", source: "rdns" });
    expect(await r.resolve("192.168.7.30")).toEqual({ host: "scylla", source: "rdns" });
    expect(calls).toBe(1);
  });
  test("no PTR record falls back to the IP", async () => {
    const r = new HostResolver("plato", async () => { throw new Error("ENOTFOUND"); });
    expect(await r.resolve("192.168.7.99")).toEqual({ host: "192.168.7.99", source: "ip" });
  });
  test("slow DNS times out to the IP", async () => {
    const r = new HostResolver("plato", () => new Promise(() => {}), 60_000, 20);
    expect(await r.resolve("192.168.7.98")).toEqual({ host: "192.168.7.98", source: "ip" });
  });
  test("a declared host names a remote sender, without DNS", async () => {
    let calls = 0;
    const r = new HostResolver("plato", async () => { calls++; return []; });
    expect(await r.resolve("192.168.7.229", "scylla")).toEqual({ host: "scylla", source: "declared" });
    expect(calls).toBe(0);
  });
  test("loopback outranks a declared host", async () => {
    const r = new HostResolver("plato", async () => []);
    expect(await r.resolve("127.0.0.1", "scylla")).toEqual({ host: "plato", source: "local" });
  });
  test("declaredHost sanitises", () => {
    expect(declaredHost({ host: "Scylla.local" })).toBe("scylla");
    expect(declaredHost({ host: "<b>x</b>" })).toBe("");
    expect(declaredHost({ host: 7 })).toBe("");
    expect(declaredHost(null)).toBe("");
  });
  test("shortHost", () => {
    expect(shortHost("Hermes.local")).toBe("hermes");
    expect(shortHost("plato.lan.escape-velocity-ventures.org.")).toBe("plato");
  });
});

// ── The log ─────────────────────────────────────────────────────

const fields = (text: string) => ({
  host: "plato", hostSource: "local" as const, ip: "127.0.0.1",
  persona: "aurelia", voice: "aurelia", endpoint: "/notify", text,
});

describe("SpokenLog", () => {
  test("ring keeps only the newest `capacity` lines, oldest first", () => {
    const log = new SpokenLog({ path: join(tmp(), "l.jsonl"), capacity: 3 });
    for (let i = 1; i <= 5; i++) log.begin(fields(`line ${i}`));
    expect(log.recent().map((l) => l.text)).toEqual(["line 3", "line 4", "line 5"]);
  });

  test("queued → speaking → played, persisted once with its outcome", () => {
    const path = join(tmp(), "l.jsonl");
    const log = new SpokenLog({ path });
    const events: string[] = [];
    log.subscribe((e) => events.push(`${e.type}:${e.line.outcome}`));
    const line = log.begin({ ...fields("hello"), outcome: "queued" });
    expect(existsSync(path)).toBe(false); // nothing final yet
    log.start(line);
    log.finish(line, "played");
    log.finish(line, "failed", "late duplicate"); // idempotent: ignored
    expect(events).toEqual(["line:queued", "update:speaking", "update:played"]);
    const rows = readFileSync(path, "utf-8").trim().split("\n").map((r) => JSON.parse(r));
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ text: "hello", outcome: "played", persona: "aurelia", host: "plato" });
    expect(rows[0].startedAt).toBeTruthy();
    expect(rows[0].endedAt).toBeTruthy();
  });

  test("finish rejects a non-final outcome", () => {
    const log = new SpokenLog({ path: join(tmp(), "l.jsonl") });
    const line = log.begin(fields("x"));
    expect(() => log.finish(line, "speaking")).toThrow();
  });

  test("seed restores the newest lines from disk and skips torn rows", () => {
    const path = join(tmp(), "l.jsonl");
    const a = new SpokenLog({ path, capacity: 50 });
    for (let i = 1; i <= 60; i++) a.finish(a.begin(fields(`n${i}`)), "played");
    writeFileSync(path, readFileSync(path, "utf-8") + '{"torn":\n', { flag: "w" });
    const b = new SpokenLog({ path, capacity: 50 });
    // Positive control: the file really holds 60 good rows.
    expect(readFileSync(path, "utf-8").trim().split("\n").length).toBe(61);
    expect(b.seed()).toBe(50);
    expect(b.recent()[0].text).toBe("n11");
    expect(b.recent()[49].text).toBe("n60");
  });

  test("rotates the file at maxBytes, keeping one previous generation", () => {
    const path = join(tmp(), "l.jsonl");
    const log = new SpokenLog({ path, maxBytes: 400 });
    for (let i = 0; i < 10; i++) log.finish(log.begin(fields(`rotation ${i}`)), "played");
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(statSync(path).size).toBeLessThan(800);
  });

  test("an unwritable path never throws into the caller", () => {
    const log = new SpokenLog({ path: "/dev/null/nope/l.jsonl" });
    const line = log.begin(fields("still spoken"));
    expect(() => log.finish(line, "played")).not.toThrow();
    expect(log.recent()[0].outcome).toBe("played");
  });

  test("a throwing subscriber does not stop the others", () => {
    const log = new SpokenLog({ path: join(tmp(), "l.jsonl") });
    let got = 0;
    log.subscribe(() => { throw new Error("dead tab"); });
    log.subscribe(() => { got++; });
    log.begin(fields("x"));
    expect(got).toBe(1);
  });
});

// ── Integration: the real server, fake Qwen + fake audio-route ──

describe("server integration", () => {
  const dir = tmp();
  const logPath = join(dir, "spoken.jsonl");
  const fakeRoute = join(dir, "audio-route");
  let qwen: ReturnType<typeof Bun.serve>;
  let proc: ReturnType<typeof Bun.spawn>;
  let base = "";

  beforeAll(async () => {
    // audio-route: probes report idle, playback succeeds.
    writeFileSync(fakeRoute, '#!/bin/sh\ncase "$1" in mic|others) echo idle;; play) exit 0;; esac\n');
    chmodSync(fakeRoute, 0o755);
    qwen = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/health") return Response.json({ status: "healthy" });
        return new Response(new Uint8Array([82, 73, 70, 70]), { headers: { "Content-Type": "audio/wav" } });
      },
    });
    const port = 20000 + Math.floor(Math.random() * 20000);
    base = `http://127.0.0.1:${port}`;
    proc = Bun.spawn(["bun", "run", join(import.meta.dir, "server.ts")], {
      env: {
        ...process.env,
        DANTE_TTS_PORT: String(port),
        QWEN_TTS_URL: `http://127.0.0.1:${qwen.port}`,
        AUDIO_ROUTE_BIN: fakeRoute,
        SPOKEN_LOG_PATH: logPath,
        DANTE_TTS_TOKEN: "test-token",
        DANTE_TTS_TEMP: join(dir, "wav"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${base}/health`)).ok) return;
      } catch {}
      await Bun.sleep(50);
    }
    throw new Error("server did not start");
  });

  afterAll(() => {
    proc?.kill();
    qwen?.stop(true);
  });

  async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 3000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v !== undefined) return v;
      await Bun.sleep(25);
    }
    throw new Error("timed out");
  }

  test("a queued /notify line is logged with persona, host and outcome", async () => {
    const r = await fetch(`${base}/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "integration hello", voice: "harmony", voice_id: "odyUrTN5HMVKujvVAgWW" }),
    });
    expect(r.status).toBe(200);
    const line = await waitFor(async () => {
      const j = await (await fetch(`${base}/log`)).json();
      const l = j.lines.find((x: any) => x.text === "integration hello");
      return l?.outcome === "played" ? l : undefined;
    });
    expect(line).toMatchObject({
      persona: "harmony",     // the requested identity, not the default voice
      voice: "aurelia",       // harmony is unmapped, so it falls back
      hostSource: "local",
      endpoint: "/notify",
    });
    const disk = readFileSync(logPath, "utf-8");
    expect(disk).toContain('"integration hello"');
  });

  test("/lines serves the page and /lines/stream starts with a snapshot", async () => {
    const page = await fetch(`${base}/lines`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('new EventSource("/lines/stream")');
    const ac = new AbortController();
    const s = await fetch(`${base}/lines/stream`, { signal: ac.signal });
    expect(s.headers.get("content-type")).toContain("text/event-stream");
    const reader = s.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toStartWith("event: snapshot\n");
    ac.abort();
  });

  test("log routes refuse anything that came through a proxy or tunnel", async () => {
    for (const path of ["/lines", "/lines/stream", "/log"]) {
      const r = await fetch(`${base}${path}`, { headers: { "cf-connecting-ip": "203.0.113.9" } });
      expect(r.status).toBe(403);
    }
  });

  test("auth: a spoofed Host header no longer skips the token; real loopback still does", async () => {
    const body = JSON.stringify({ text: "x" });
    // Through a tunnel: arrives on loopback, but carries proxy headers.
    const spoofed = await fetch(`${base}/speak/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost:8770", "x-forwarded-for": "198.51.100.7" },
      body,
    });
    expect(spoofed.status).toBe(401);
    // Positive control: a genuinely local hook, no token, is still accepted.
    const local = await fetch(`${base}/status`);
    expect(local.status).toBe(200);
    // And the token still works for proxied callers.
    const withToken = await fetch(`${base}/status`, {
      headers: { "x-forwarded-for": "198.51.100.7", Authorization: "Bearer test-token" },
    });
    expect(withToken.status).toBe(200);
  });
});
