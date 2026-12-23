// Map ElevenLabs voice IDs → Qwen3 voice reference names
export const QWEN3_VOICE_MAP: Record<string, string> = {
  // --- Primary voices ---
  'odyUrTN5HMVKujvVAgWW': 'aurelia',     // Aurelia (DA)
  'cgSgspJ2msm6clMCkdW9': 'tinkerbelle', // TinkerBelle

  // --- Role-based voices (voices.json) ---
  'bIHbv24MWmeRgasZH58o': 'will',        // Default/Assistant/Engineer/Security
  'MClEFoImJXBTgLwdLI5n': 'researcher',  // Researcher/Architect/Designer/Writer
  'M563YhMmA0S8vEYwkgYa': 'analyst',     // Analyst/Intern

  // --- Named agent voices ---
  'fTtv3eikoepIosk8dTZ5': 'vera',        // Vera Sterling (Algorithm)
  'ZF6FPAbjXT4488VcRRnw': 'priya',       // Priya Desai (Artist + Designer)
  'AXdMgz6evoL7OPd7eU12': 'ava',         // Ava Chen/Sterling (Researchers + QA)
  '8xsdoepm9GrzPPzYsiLP': 'remy',        // Remy (CodexResearcher)
  'iLVmqjzCGGvqtMCk6vVQ': 'marcus',     // Marcus Webb (Engineer + Gemini)
  'fSw26yDDQPyodv5JgLow': 'johannes',    // Johannes (GrokResearcher)
  // NOTE: serena (muZKMsIDGYtIkjjiUS82) and rook (xvHLFjaUEpx4BOf7EiDd)
  // not cloned — ElevenLabs voices deleted/expired. They fall through to ElevenLabs API.
};

// Personas whose voice is our own and was never an ElevenLabs voice. The
// ElevenLabs tier must not speak for them: it could only use someone else's voice.
const NO_ELEVENLABS_PERSONAS = new Set(['aurelia']);

// ElevenLabs voices we no longer use. The IDs stay in QWEN3_VOICE_MAP so older
// configs still route to the right Qwen3 voice, but they never reach ElevenLabs.
const RETIRED_ELEVENLABS_IDS = new Set(['odyUrTN5HMVKujvVAgWW']);

// Reverse map: Qwen3 friendly names → ElevenLabs voice IDs (for tier 3 fallback)
const ELEVENLABS_VOICE_MAP: Record<string, string> = Object.fromEntries(
  Object.entries(QWEN3_VOICE_MAP).map(([elevenId, qwenName]) => [qwenName, elevenId])
);

/**
 * The ElevenLabs voice ID for tier 3, or null when ElevenLabs must not be used
 * and the cascade should go on to the next tier.
 */
export function elevenLabsVoiceFor(voice: string, qwen3Voice?: string): string | null {
  if (qwen3Voice && NO_ELEVENLABS_PERSONAS.has(qwen3Voice)) return null;
  const id = ELEVENLABS_VOICE_MAP[voice] || voice;
  return RETIRED_ELEVENLABS_IDS.has(id) ? null : id;
}
