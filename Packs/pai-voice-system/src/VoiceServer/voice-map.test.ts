import { describe, expect, test } from "bun:test";
import { QWEN3_VOICE_MAP, elevenLabsVoiceFor } from "./voice-map";

const RETIRED = "odyUrTN5HMVKujvVAgWW";
const TINKERBELLE = "cgSgspJ2msm6clMCkdW9";

describe("elevenLabsVoiceFor", () => {
  // Every way a request can name Aurelia: [voice, resolved Qwen3 name]
  test.each([
    ["aurelia", "aurelia"],
    [RETIRED, "aurelia"],
    ["aurelia", undefined],
    [RETIRED, undefined],
    [TINKERBELLE, "aurelia"], // persona wins over a mismatched ID
    [RETIRED, "cybill"], // another persona sent with the retired default ID
    ["aurelia", "cybill"],
  ])("never uses ElevenLabs for voice=%s persona=%s", (voice, persona) => {
    expect(elevenLabsVoiceFor(voice, persona)).toBeNull();
  });

  test("other voices still resolve, by name or by ID", () => {
    expect(elevenLabsVoiceFor("tinkerbelle", "tinkerbelle")).toBe(TINKERBELLE);
    expect(elevenLabsVoiceFor(TINKERBELLE, "tinkerbelle")).toBe(TINKERBELLE);
    expect(elevenLabsVoiceFor("unmapped-id")).toBe("unmapped-id");
  });

  test("the retired ID still routes to Aurelia's Qwen3 voice", () => {
    expect(QWEN3_VOICE_MAP[RETIRED]).toBe("aurelia");
  });
});
