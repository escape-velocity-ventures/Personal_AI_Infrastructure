import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  HostResolver,
  SpokenLog,
  bearerMatches,
  declaredHost,
  isLanPageRequest,
  isLocalHookRequest,
  isOwnHost,
  ownHostNames,
  isSameOriginPageRequest,
  parseHostHeader,
  isLanDirect,
  isLoopback,
  isPrivateLan,
  normalizeIp,
  requestedPersona,
  requestedSession,
  requestedOriginal,
  shortHost,
} from "./spoken-log";
import { MuteState } from "./mute";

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

// ── Request origin: executed truth tables ───────────────────────

describe("parseHostHeader", () => {
  const rows: Array<[string | null, string]> = [
    ["localhost:8770", "localhost"],
    ["PLATO.local:8770", "plato.local"],
    ["127.0.0.1:8770", "127.0.0.1"],
    ["[::1]:8770", "::1"],
    ["[::1]", "::1"],
    ["plato.lan.example.org.", "plato.lan.example.org"],
    ["192.168.7.11", "192.168.7.11"],
    ["attacker.example:80", "attacker.example"],
    ["", ""],
    [null, ""],
    ["host:notaport", ""],
    ["[::1]junk", ""],
    ["::1", ""],
  ];
  for (const [input, want] of rows) {
    test(`${JSON.stringify(input)} → ${JSON.stringify(want)}`, () => {
      expect(parseHostHeader(input)).toBe(want);
    });
  }
});

describe("ownHostNames / isOwnHost", () => {
  const names = ownHostNames("plato.lan.example.org", ["192.168.7.11", "::ffff:10.0.0.4", "fe80::1%en0", "127.0.0.1"]);
  const rows: Array<[string, boolean]> = [
    ["localhost:8770", true],
    ["127.0.0.1:8770", true],
    ["[::1]:8770", true],
    ["plato:8770", true],
    ["plato.local:8770", true],
    ["plato.lan.example.org:8770", true],
    ["192.168.7.11:8770", true],
    ["10.0.0.4:8770", true],
    ["[fe80::1]:8770", true],
    ["attacker.example:8770", false],    // DNS rebinding
    ["plato.attacker.example", false],
    ["scylla.local:8770", false],
    ["", false],
  ];
  for (const [host, want] of rows) {
    test(`Host ${JSON.stringify(host)} → own=${want}`, () => {
      expect(isOwnHost(host || null, names)).toBe(want);
    });
  }
});

describe("isLanPageRequest / isLocalHookRequest", () => {
  const names = ownHostNames("plato.lan.example.org", ["192.168.7.11"]);
  const H = (o: Record<string, string>) => new Headers(o);
  // ip, headers, lanPage, localHook
  const rows: Array<[string, string, Headers, boolean, boolean]> = [
    ["local hook", "127.0.0.1", H({ host: "localhost:8770" }), true, true],
    ["LAN browser by name", "192.168.7.30", H({ host: "plato.local:8770" }), true, false],
    ["LAN browser by IP", "192.168.7.30", H({ host: "192.168.7.11:8770" }), true, false],
    ["rebinding read from LAN", "192.168.7.30", H({ host: "attacker.example" }), false, false],
    ["rebinding write on loopback", "127.0.0.1", H({ host: "attacker.example:8770" }), false, false],
    ["loopback page POST (Origin)", "127.0.0.1", H({ host: "127.0.0.1:8770", origin: "http://evil.example" }), true, false],
    ["loopback, own Origin still a browser", "127.0.0.1", H({ host: "localhost:8770", origin: "http://localhost:8770" }), true, false],
    ["tunnel (cloudflared on loopback)", "127.0.0.1", H({ host: "localhost:8770", "cf-connecting-ip": "203.0.113.9" }), false, false],
    ["no Host at all", "127.0.0.1", H({}), false, false],
    ["public", "8.8.8.8", H({ host: "plato.local:8770" }), false, false],
  ];
  for (const [label, ip, headers, lanPage, localHook] of rows) {
    test(`${label} → page=${lanPage} hook=${localHook}`, () => {
      expect(isLanPageRequest(ip, headers, names)).toBe(lanPage);
      expect(isLocalHookRequest(ip, headers, names)).toBe(localHook);
    });
  }
});

describe("bearerMatches", () => {
  test("matches only the exact header", () => {
    expect(bearerMatches("Bearer s3cret", "s3cret")).toBe(true);
    expect(bearerMatches("Bearer s3cre", "s3cret")).toBe(false);
    expect(bearerMatches("bearer s3cret", "s3cret")).toBe(false);
    expect(bearerMatches(null, "s3cret")).toBe(false);
  });
  test("an empty configured token never matches (fail closed)", () => {
    expect(bearerMatches("Bearer ", "")).toBe(false);
    expect(bearerMatches("", "")).toBe(false);
  });
});

// ── Integration: the real server, fake Qwen + fake audio-route ──

interface Instance {
  base: string;
  port: number;
  logPath: string;
  /** Every player invocation, one line each: "play" or "afplay". */
  calls: () => string[];
  /** Synthesis requests the fake Qwen backend has received. */
  synths: () => number;
  stop: () => void;
}

interface StartOpts {
  /** How long a fake `audio-route play` lasts (seconds). */
  playSeconds?: number;
  /** Reuse a mute state file (to test persistence across restarts). */
  muteStatePath?: string;
}

async function startServer(token: string | null, opts: StartOpts = {}): Promise<Instance> {
  const dir = tmp();
  const logPath = join(dir, "spoken.jsonl");
  const callsPath = join(dir, "calls.log");
  const bin = join(dir, "bin");
  require("fs").mkdirSync(bin);
  const fakeRoute = join(dir, "audio-route");
  // audio-route: probes report idle; play records the call, then lasts
  // playSeconds (exec, so killing the player kills the sleep too).
  writeFileSync(fakeRoute,
    `#!/bin/sh\ncase "$1" in mic|others) echo idle;; play) echo play >> '${callsPath}'; exec sleep ${opts.playSeconds ?? 0};; esac\n`);
  chmodSync(fakeRoute, 0o755);
  // A fake afplay first on PATH: the fallback must never play a muted line.
  writeFileSync(join(bin, "afplay"), `#!/bin/sh\necho afplay >> '${callsPath}'\nexit 0\n`);
  chmodSync(join(bin, "afplay"), 0o755);
  let synthCount = 0;
  const qwen = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/health") return Response.json({ status: "healthy" });
      synthCount++;
      return new Response(new Uint8Array([82, 73, 70, 70]), { headers: { "Content-Type": "audio/wav" } });
    },
  });
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    DANTE_TTS_PORT: String(port),
    QWEN_TTS_URL: `http://127.0.0.1:${qwen.port}`,
    AUDIO_ROUTE_BIN: fakeRoute,
    SPOKEN_LOG_PATH: logPath,
    MUTE_STATE_PATH: opts.muteStatePath ?? join(dir, "mute.json"),
    DANTE_TTS_TEMP: join(dir, "wav"),
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  };
  delete env.DANTE_TTS_TOKEN;
  if (token !== null) env.DANTE_TTS_TOKEN = token;
  const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "server.ts")], { env, stdout: "pipe", stderr: "pipe" });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) {
        const calls = () => (existsSync(callsPath) ? readFileSync(callsPath, "utf-8").split("\n").filter(Boolean) : []);
        return { base, port, logPath, calls, synths: () => synthCount, stop: () => { proc.kill(); qwen.stop(true); } };
      }
    } catch {}
    await Bun.sleep(50);
  }
  proc.kill();
  qwen.stop(true);
  throw new Error("server did not start");
}

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v !== undefined) return v;
    await Bun.sleep(25);
  }
  throw new Error("timed out");
}

const json = { "Content-Type": "application/json" };

describe("server integration (token configured)", () => {
  let s: Instance;
  beforeAll(async () => { s = await startServer("test-token"); });
  afterAll(() => s?.stop());

  test("a queued /notify line is logged with persona, host and outcome", async () => {
    const r = await fetch(`${s.base}/notify`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ message: "integration hello", voice: "harmony", voice_id: "odyUrTN5HMVKujvVAgWW" }),
    });
    expect(r.status).toBe(200);
    const line = await waitFor(async () => {
      const j = await (await fetch(`${s.base}/log`)).json();
      const l = j.lines.find((x: any) => x.text === "integration hello");
      return l?.outcome === "played" ? l : undefined;
    });
    expect(line).toMatchObject({
      persona: "harmony",     // the requested identity, not the default voice
      voice: "aurelia",       // harmony is unmapped, so it falls back
      hostSource: "local",
      endpoint: "/notify",
    });
    expect(readFileSync(s.logPath, "utf-8")).toContain('"integration hello"');
  });

  test("/lines serves the page and /lines/stream starts with a snapshot", async () => {
    const page = await fetch(`${s.base}/lines`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('new EventSource("/lines/stream")');
    const ac = new AbortController();
    const st = await fetch(`${s.base}/lines/stream`, { signal: ac.signal });
    expect(st.headers.get("content-type")).toContain("text/event-stream");
    const { value } = await st.body!.getReader().read();
    expect(new TextDecoder().decode(value)).toStartWith("event: snapshot\n");
    ac.abort();
  });

  // Executed against the real server. The socket is always loopback here, so
  // each row varies only what a browser or attacker controls.
  const rows: Array<[string, string, string, Record<string, string>, number]> = [
    // label,                                        method, path,          headers,                                                   want
    ["read, own Host (control)",                     "GET",  "/log",         {},                                                        200],
    ["read, Host localhost (control)",               "GET",  "/log",         { Host: "localhost:8770" },                                200],
    ["read via tunnel header",                       "GET",  "/log",         { "cf-connecting-ip": "203.0.113.9" },                     403],
    ["read /lines via tunnel header",                "GET",  "/lines",       { "cf-connecting-ip": "203.0.113.9" },                     403],
    ["read /lines/stream via tunnel header",         "GET",  "/lines/stream",{ "cf-connecting-ip": "203.0.113.9" },                     403],
    ["DNS rebinding read /log",                      "GET",  "/log",         { Host: "attacker.example" },                              403],
    ["DNS rebinding read /lines",                    "GET",  "/lines",       { Host: "attacker.example:8770" },                         403],
    ["DNS rebinding read /lines/stream",             "GET",  "/lines/stream",{ Host: "attacker.example" },                              403],
    ["local hook write, no token (control)",         "POST", "/speak/queue", { ...json, Host: "localhost:8770" },                       200],
    ["DNS rebinding write on loopback, no token",    "POST", "/speak/queue", { ...json, Host: "attacker.example:8770" },                401],
    ["browser page write on loopback (Origin)",      "POST", "/speak/queue", { ...json, Origin: "http://evil.example" },                401],
    ["page write with own-host Origin",              "POST", "/speak/queue", { ...json, Origin: "http://localhost:8770" },              401],
    ["tunnel write, spoofed Host: localhost",        "POST", "/speak/queue", { ...json, Host: "localhost:8770", "x-forwarded-for": "198.51.100.7" }, 401],
    ["token works for any caller (control)",         "POST", "/speak/queue", { ...json, Host: "attacker.example", Origin: "http://x", Authorization: "Bearer test-token" }, 200],
    ["wrong token",                                  "POST", "/speak/queue", { ...json, Origin: "http://x", Authorization: "Bearer nope" }, 401],
  ];
  for (const [label, method, path, headers, want] of rows) {
    test(`${label} → ${want}`, async () => {
      const ac = new AbortController();
      const r = await fetch(`${s.base}${path}`, {
        method,
        headers,
        body: method === "POST" ? JSON.stringify({ text: label }) : undefined,
        signal: ac.signal,
      });
      ac.abort(); // the stream route would otherwise stay open
      expect(r.status).toBe(want);
    });
  }
});

describe("server integration (NO token configured: fails closed)", () => {
  let s: Instance;
  beforeAll(async () => { s = await startServer(null); });
  afterAll(() => s?.stop());

  const rows: Array<[string, Record<string, string>, number]> = [
    ["local hook still works (control)",    { ...json, Host: "localhost:8770" },                         200],
    ["browser page (Origin)",               { ...json, Origin: "http://evil.example" },                  401],
    ["proxied caller",                      { ...json, "x-forwarded-for": "198.51.100.7" },              401],
    ["empty bearer does not match ''",      { ...json, Origin: "http://x", Authorization: "Bearer " },   401],
  ];
  for (const [label, headers, want] of rows) {
    test(`${label} → ${want}`, async () => {
      const r = await fetch(`${s.base}/speak/queue`, { method: "POST", headers, body: JSON.stringify({ text: label }) });
      expect(r.status).toBe(want);
    });
  }
});

// ── Session field ───────────────────────────────────────────────

describe("requestedSession", () => {
  const rows: Array<[unknown, string | undefined]> = [
    [{ session: "%3" }, "%3"],
    [{ session: " %12 " }, "%12"],
    [{ session: "aurelia-pai" }, "aurelia-pai"],
    [{ session: "harmony" }, "harmony"],
    [{ session: "" }, undefined],
    [{ session: "<b>x</b>" }, undefined],
    [{ session: "a b" }, undefined],
    [{ session: "x".repeat(65) }, undefined],
    [{ session: 3 }, undefined],
    [{}, undefined],
    [null, undefined],
  ];
  for (const [body, want] of rows) {
    test(`${JSON.stringify(body)?.slice(0, 40)} → ${want}`, () => {
      expect(requestedSession(body)).toBe(want);
    });
  }
});

// ── Same-origin page request (the mute switch) ──────────────────

describe("isSameOriginPageRequest", () => {
  const names = ownHostNames("plato.lan.example.org", ["192.168.7.21"]);
  const H = (o: Record<string, string>) => new Headers(o);
  const rows: Array<[string, string, Headers, boolean]> = [
    ["page by name", "192.168.7.30", H({ host: "plato:8770", origin: "http://plato:8770" }), true],
    ["page by IP", "192.168.7.30", H({ host: "192.168.7.21:8770", origin: "http://192.168.7.21:8770" }), true],
    ["no Origin (curl)", "192.168.7.30", H({ host: "plato:8770" }), false],
    ["cross-site page", "192.168.7.30", H({ host: "plato:8770", origin: "http://evil.example" }), false],
    ["same host, other port", "192.168.7.30", H({ host: "plato:8770", origin: "http://plato:9000" }), false],
    ["https origin", "192.168.7.30", H({ host: "plato:8770", origin: "https://plato:8770" }), false],
    ["DNS rebinding", "192.168.7.30", H({ host: "evil.example:8770", origin: "http://evil.example:8770" }), false],
    ["via tunnel", "127.0.0.1", H({ host: "plato:8770", origin: "http://plato:8770", "cf-connecting-ip": "203.0.113.9" }), false],
    ["opaque origin", "192.168.7.30", H({ host: "plato:8770", origin: "null" }), false],
  ];
  for (const [label, ip, headers, want] of rows) {
    test(`${label} → ${want}`, () => {
      expect(isSameOriginPageRequest(ip, headers, names)).toBe(want);
    });
  }
});

// ── MuteState ───────────────────────────────────────────────────

describe("MuteState", () => {
  test("mute, unmute, and persistence across instances", () => {
    const p = join(tmp(), "mute.json");
    const a = new MuteState(p);
    expect(a.isMuted()).toBe(false);
    a.set(true, undefined, "page");
    expect(a.snapshot()).toMatchObject({ muted: true, by: "page" });
    expect(a.snapshot().until).toBeUndefined();
    const b = new MuteState(p);         // a restart
    expect(b.isMuted()).toBe(true);
    b.set(false);
    expect(new MuteState(p).isMuted()).toBe(false);
  });

  test("an expiry resumes playback on its own (clock-driven)", () => {
    let t = Date.parse("2026-12-22T19:00:00Z");
    const m = new MuteState(join(tmp(), "mute.json"), () => new Date(t));
    m.set(true, 30);
    expect(m.snapshot().until).toBe("2026-12-22T19:30:00.000Z");
    t += 29 * 60_000;
    expect(m.isMuted()).toBe(true);
    t += 2 * 60_000;
    expect(m.isMuted()).toBe(false);
  });

  test("an expired mute on disk loads as unmuted", () => {
    const p = join(tmp(), "mute.json");
    writeFileSync(p, JSON.stringify({ muted: true, since: "2026-01-01T00:00:00Z", until: "2026-01-01T01:00:00Z" }));
    expect(new MuteState(p).isMuted()).toBe(false);
  });

  test("a corrupt state file starts unmuted rather than silencing the house", () => {
    const p = join(tmp(), "mute.json");
    writeFileSync(p, "{not json");
    expect(new MuteState(p).isMuted()).toBe(false);
  });

  test("minutes: clamped to 24h; nonsense means until turned off", () => {
    let t = Date.parse("2026-12-22T00:00:00Z");
    const m = new MuteState(join(tmp(), "mute.json"), () => new Date(t));
    expect(m.set(true, 10_000).until).toBe("2026-12-23T00:00:00.000Z");
    for (const bad of [0, -5, NaN, Infinity]) {
      expect(m.set(true, bad).until).toBeUndefined();
    }
  });

  test("subscribers hear every change; re-muting keeps the original start", () => {
    let t = Date.parse("2026-12-22T00:00:00Z");
    const m = new MuteState(join(tmp(), "mute.json"), () => new Date(t));
    const seen: boolean[] = [];
    m.subscribe((s) => seen.push(s.muted));
    m.set(true);
    const since = m.snapshot().since;
    t += 60_000;
    m.set(true, 30);
    expect(m.snapshot().since).toBe(since);
    m.set(false);
    expect(seen).toEqual([true, true, false]);
  });
});

// ── Integration: mute + session against the real server ─────────

describe("server integration: mute and session", () => {
  let s: Instance;
  const mutePath = join(tmp(), "mute.json");
  beforeAll(async () => { s = await startServer("test-token", { playSeconds: 4, muteStatePath: mutePath }); });
  afterAll(() => s?.stop());

  const logLine = async (text: string) => {
    const j = await (await fetch(`${s.base}/log`)).json();
    return j.lines.find((x: any) => x.text === text);
  };
  const page = (o: Record<string, string> = {}) => ({
    "Content-Type": "application/json",
    Host: `127.0.0.1:${s.port}`,
    Origin: `http://127.0.0.1:${s.port}`,
    ...o,
  });
  const setMute = (muted: boolean, headers: Record<string, string>, minutes?: number) =>
    fetch(`${s.base}/mute`, { method: "POST", headers, body: JSON.stringify(minutes ? { muted, minutes } : { muted }) });

  test("session is stored with the line and returned by /log", async () => {
    await setMute(false, page());
    await fetch(`${s.base}/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "session line", voice: "aurelia", session: "%7" }),
    });
    // Wait for the FINAL outcome: the fake player runs 4s, and a line still
    // playing would hold the queue for the next test.
    const l = await waitFor(async () => { const x = await logLine("session line"); return x?.outcome === "played" ? x : undefined; }, 7000);
    expect(l.session).toBe("%7");
  }, 10_000);

  test("who may toggle mute", async () => {
    // Positive controls.
    expect((await setMute(false, page())).status).toBe(200);
    expect((await setMute(false, { "Content-Type": "application/json" })).status).toBe(200); // local hook, no Origin
    // Refusals.
    expect((await setMute(true, page({ Origin: "http://evil.example" }))).status).toBe(401);
    expect((await setMute(true, page({ Host: "evil.example:8770", Origin: "http://evil.example:8770" }))).status).toBe(401);
    expect((await setMute(true, page({ "cf-connecting-ip": "203.0.113.9" }))).status).toBe(401);
    expect((await fetch(`${s.base}/mute`)).status).toBe(200);
    const st = await (await fetch(`${s.base}/mute`)).json();
    expect(st.muted).toBe(false); // none of the refused requests took effect
    expect((await fetch(`${s.base}/mute`, { method: "POST", headers: page(), body: "{}" })).status).toBe(400);
  });

  test("muting stops the line being played, without an afplay fallback", async () => {
    await setMute(false, page());
    const before = s.calls().length;
    await fetch(`${s.base}/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "long line", voice: "aurelia" }),
    });
    await waitFor(async () => ((await logLine("long line"))?.outcome === "speaking" && s.calls().length > before ? true : undefined), 3000);
    const t0 = Date.now();
    expect((await setMute(true, page(), 60)).status).toBe(200);
    const l = await waitFor(async () => { const x = await logLine("long line"); return x?.outcome === "muted" ? x : undefined; }, 2000);
    expect(Date.now() - t0).toBeLessThan(2000); // well under the 4s the player would run
    expect(l.error).toBe("stopped by mute");
    expect(s.calls().slice(before)).toEqual(["play"]); // no afplay
  });

  test("lines arriving while muted are logged 'muted', never synthesised, never played", async () => {
    const before = s.calls().length;
    const synthBefore = s.synths();
    for (const path of ["/notify", "/speak/queue", "/speak"]) {
      const text = `muted via ${path}`;
      const body = path === "/notify" ? { message: text, voice: "cybill" } : { text, voice: "cybill" };
      const r = await fetch(`${s.base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect(r.status).toBe(200);
      const l = await waitFor(async () => { const x = await logLine(text); return x?.outcome === "muted" ? x : undefined; }, 3000);
      expect(l.persona).toBe("cybill");
    }
    expect(s.calls().length).toBe(before);
    expect(s.synths()).toBe(synthBefore); // muted lines cost no GPU time
    expect((await (await fetch(`${s.base}/health`)).json()).muted).toBe(true);
  });

  test("the stream reports mute state on connect", async () => {
    const ac = new AbortController();
    const st = await fetch(`${s.base}/lines/stream`, { signal: ac.signal });
    const reader = st.body!.getReader();
    let text = "";
    while (!text.includes("event: mute")) text += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(text).toMatch(/event: mute\ndata: \{"muted":true/);
  });

  test("mute survives a gateway restart; unmute then plays again", async () => {
    s.stop();
    s = await startServer("test-token", { playSeconds: 0, muteStatePath: mutePath });
    expect((await (await fetch(`${s.base}/mute`)).json()).muted).toBe(true);
    await setMute(false, page());
    await fetch(`${s.base}/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "after unmute", voice: "aurelia" }),
    });
    const l = await waitFor(async () => { const x = await logLine("after unmute"); return x?.outcome === "played" ? x : undefined; }, 3000);
    expect(l.outcome).toBe("played");
    expect(s.calls()).toEqual(["play"]);
  });
});

// ── Original (pre-transformation) text ──────────────────────────

describe("requestedOriginal", () => {
  test("accepts a string, trims it, caps its length", () => {
    expect(requestedOriginal({ original: " PR 32 merged; CI green. " })).toBe("PR 32 merged; CI green.");
    expect(requestedOriginal({ original: "" })).toBeUndefined();
    expect(requestedOriginal({ original: 7 })).toBeUndefined();
    expect(requestedOriginal({ original: "x".repeat(11) }, 10)).toBeUndefined();
    expect(requestedOriginal(null)).toBeUndefined();
  });
});

describe("server integration: original text", () => {
  let s: Instance;
  beforeAll(async () => { s = await startServer("test-token"); });
  afterAll(() => s?.stop());

  const final = (text: string) => waitFor(async () => {
    const j = await (await fetch(`${s.base}/log`)).json();
    const l = j.lines.find((x: any) => x.text === text);
    return l && l.outcome !== "queued" && l.outcome !== "speaking" ? l : undefined;
  }, 4000);

  test("the log shows the original; the TTS payload is kept as `spoken`", async () => {
    await fetch(`${s.base}/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "[⚠️ caution] pie 32 merged; C I green.", original: "PR 32 merged; CI green.", voice: "cybill" }),
    });
    const l = await final("PR 32 merged; CI green.");
    expect(l.spoken).toBe("[⚠️ caution] pie 32 merged; C I green.");
    expect(l.outcome).toBe("played");
  });

  test("without `original`, the payload is the text and nothing extra is stored", async () => {
    await fetch(`${s.base}/speak/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "plain line", voice: "aurelia" }),
    });
    const l = await final("plain line");
    expect(l.spoken).toBeUndefined();
  });

  test("an original identical to the payload stores no duplicate", async () => {
    await fetch(`${s.base}/speak/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "same both ways", original: "same both ways", voice: "aurelia" }),
    });
    const l = await final("same both ways");
    expect(l.spoken).toBeUndefined();
  });
});
