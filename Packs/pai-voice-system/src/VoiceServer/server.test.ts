/**
 * Runs the real server with every Qwen3 tier down, and records what it asks
 * ElevenLabs for. No network calls leave the test and nothing is spoken.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "events";
import { mkdtempSync, rmSync } from "fs";
import * as os from "os";
import { join } from "path";

const RETIRED = "odyUrTN5HMVKujvVAgWW";
const TINKERBELLE = "cgSgspJ2msm6clMCkdW9";

const realFetch = globalThis.fetch;
const realEnv = { ...process.env };
const realOs = { ...os };
const home = mkdtempSync(join(os.tmpdir(), "voice-server-"));
let elevenLabs: string[] = [];
let spawned: string[] = [];
const ports: Record<string, number> = {};

function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

beforeAll(async () => {
  // An empty home: no ~/.env (it would load real keys) and no DAIDENTITY.md.
  mock.module("os", () => ({ ...realOs, homedir: () => home }));
  mock.module("child_process", () => ({
    spawn: (command: string) => {
      spawned.push(command);
      const proc = new EventEmitter();
      queueMicrotask(() => proc.emit("exit", 0));
      return proc;
    },
  }));
  globalThis.fetch = (async (input: any) => {
    const url = String(input?.url ?? input);
    const id = url.match(/^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\/(.*)$/);
    if (id) {
      elevenLabs.push(id[1]);
      return new Response("stubbed failure", { status: 500 });
    }
    throw new Error("Qwen3 is down in this test");
  }) as typeof fetch;

  process.env.ELEVENLABS_API_KEY = "test-key";
  process.env.ELEVENLABS_VOICE_ID = RETIRED; // the default voice on older configs
  for (const backend of ["auto", "qwen3"]) {
    ports[backend] = freePort();
    process.env.PORT = String(ports[backend]);
    process.env.TTS_BACKEND = backend;
    await import(`./server.ts?backend=${backend}`);
  }
});

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const k of Object.keys(process.env)) if (!(k in realEnv)) delete process.env[k];
  Object.assign(process.env, realEnv);
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  elevenLabs = [];
  spawned = [];
});

async function notify(backend: string, body: object) {
  const res = await realFetch(`http://127.0.0.1:${ports[backend]}/notify`, {
    method: "POST",
    body: JSON.stringify({ title: "Test", message: "Testing the fallback.", ...body }),
  });
  expect(res.status).toBe(200);
}

describe("ElevenLabs tier, Qwen3 down", () => {
  test.each([
    ["Aurelia by name", { voice: "aurelia", voice_id: "aurelia" }],
    ["Aurelia by retired ID", { voice_id: RETIRED }],
    ["Aurelia with another persona's ID", { voice: "aurelia", voice_id: TINKERBELLE }],
    ["another persona, retired default ID", { voice: "cybill" }],
    ["nothing named, retired default ID", {}],
  ])("%s: skips ElevenLabs and uses say", async (_name, body) => {
    await notify("auto", body);
    expect(elevenLabs).toEqual([]);
    expect(spawned).toContain("/usr/bin/say");
  });

  test("control: another persona's own ID does reach ElevenLabs", async () => {
    await notify("auto", { voice: "tinkerbelle", voice_id: TINKERBELLE });
    expect(elevenLabs).toEqual([TINKERBELLE]);
  });

  test("TTS_BACKEND=qwen3 never uses ElevenLabs, and /health says so", async () => {
    await notify("qwen3", { voice: "tinkerbelle", voice_id: TINKERBELLE });
    expect(elevenLabs).toEqual([]);
    const tier3 = async (backend: string) =>
      (await (await realFetch(`http://127.0.0.1:${ports[backend]}/health`)).json()).tts_cascade[2];
    expect(await tier3("qwen3")).toEqual({ tier: 3, name: "elevenlabs", available: false });
    expect(await tier3("auto")).toEqual({ tier: 3, name: "elevenlabs", available: true });
  });
});
