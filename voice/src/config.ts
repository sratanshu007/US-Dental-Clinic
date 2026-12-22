// Voice agent settings (environment / .env). Every AI vendor here needs a signed BAA before real patient calls.
import "dotenv/config";

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}
const env = (name: string, fallback = "") => process.env[name] ?? fallback;

const LLM_BASES: Record<string, string> = { openai: "https://api.openai.com/v1", xai: "https://api.x.ai/v1" };
const llmProvider = env("LLM_PROVIDER", "openai").toLowerCase();
const llmModel = env("OPENAI_MODEL", llmProvider === "openai" ? "gpt-4o-mini" : "");
// Text-to-speech provider. Voices are stored with a prefix ("rime:luna", "azure:en-US-AvaMultilingualNeural");
// a voice without a prefix is a Deepgram voice. Speech-to-text stays on Deepgram whichever TTS is chosen.
const ttsProvider = env("TTS_PROVIDER", "deepgram").toLowerCase();
if (!["deepgram", "rime", "azure"].includes(ttsProvider)) throw new Error("TTS_PROVIDER must be deepgram, rime or azure");
const prefixed = (provider: string, v: string) => (provider === "deepgram" || !v ? v : `${provider}:${v}`);
if (!llmModel) throw new Error("Set OPENAI_MODEL to the model name from your provider's console (e.g. a Grok model for xAI)");

export const config = {
  env: env("NODE_ENV", "development"),
  port: Number(env("PORT", "7860")),
  // Public HTTPS URL of THIS service (Plivo calls it), e.g. https://voice.yourdomain.com
  publicUrl: env("PUBLIC_URL", "http://localhost:7860").replace(/\/$/, ""),
  apiUrl: env("API_URL", "http://localhost:4000").replace(/\/$/, ""),
  internalApiKey: req("INTERNAL_API_KEY"),

  plivo: {
    authId: env("PLIVO_AUTH_ID"),
    authToken: env("PLIVO_AUTH_TOKEN"),
    apiBase: env("PLIVO_API_BASE", "https://api.plivo.com").replace(/\/$/, ""),
    verifySignature: env("VERIFY_PLIVO_SIGNATURE", "true").toLowerCase() === "true",
  },

  llm: {
    provider: llmProvider,
    apiKey: env("OPENAI_API_KEY") || env("XAI_API_KEY"),
    baseUrl: (env("OPENAI_BASE_URL") || LLM_BASES[llmProvider] || LLM_BASES.openai).replace(/\/$/, ""),
    model: llmModel,
    summaryModel: env("SUMMARY_MODEL", llmModel),
    temperatureRaw: env("LLM_TEMPERATURE", "0.4"),
    temperature: Number(env("LLM_TEMPERATURE", "0.4")),
    tokenParam: env("LLM_TOKEN_PARAM", llmProvider === "openai" ? "max_completion_tokens" : "max_tokens"),
    maxTokens: Number(env("LLM_MAX_TOKENS", "300")),
    maxTokensTool: Number(env("LLM_MAX_TOKENS_TOOL", "400")),
  },

  deepgram: {
    apiKey: env("DEEPGRAM_API_KEY"),
    // Overridable for tests / regional endpoints
    wsUrl: env("DEEPGRAM_WS_URL", "wss://api.deepgram.com/v1/listen"),
    apiUrl: env("DEEPGRAM_API_URL", "https://api.deepgram.com/v1"),
    sttModel: env("DEEPGRAM_STT_MODEL", "nova-3"),
    voice: env("DEEPGRAM_VOICE", "aura-2-helena-en"),
    // Pro plan Spanish clinics: an Aura-2 voice that switches between English and Spanish in one reply
    // (Deepgram's code-switching voices: aquila, carina, diana, javier, selena)
    spanishVoice: env("SPANISH_VOICE", "aura-2-selena-es"),
    // Caller language: "en" for US clinics (most accurate), "multi" for English + Spanish callers
    language: env("STT_LANGUAGE", "en"),
    // Silence (ms) that ends the caller's turn. Too low (e.g. 300-350) talks over callers who pause briefly.
    endpointingMs: Number(env("ENDPOINTING_MS", "450")),
    // Extra wait when the caller seems mid-sentence ("my name is...", "um", "and")
    incompleteWaitMs: Number(env("INCOMPLETE_WAIT_MS", "1100")),
    // If no reply audio has started this long after the caller stopped, say a quick "Mm-hmm." (0 = off).
    // Off by default: on real calls it can sound like the AI is cutting in.
    thinkingAckMs: Number(env("THINKING_ACK_MS", "0")),
  },

  tts: {
    provider: ttsProvider as "deepgram" | "rime" | "azure",
    // Speaking rate multiplier (0.7 to 1.5). Slightly below 1 (e.g. 0.95) sounds calmer and clearer on phone calls.
    speed: Math.min(1.5, Math.max(0.7, Number(env("TTS_SPEED", "1")) || 1)),
    // Deepgram Flux /v2/speak expressivity (-2..2 integer, optional). Leave unset for neutral, 1 for livelier cadence.
    expressivity: env("TTS_EXPRESSIVITY").trim() === "" ? null : Math.min(2, Math.max(-2, Math.round(Number(env("TTS_EXPRESSIVITY"))))),
    // Lightweight 8 kHz EQ, level normalization, and peak soft-limiter for outbound Plivo audio.
    audioConditioning: env("AUDIO_CONDITIONING", "true").toLowerCase() !== "false",
    rime: {
      apiKey: env("RIME_API_KEY"),
      // Coda: POST https://coda.api.rime.ai/ (Mist v3: https://mist.api.rime.ai/). Each Coda voice speaks one language.
      url: env("RIME_URL", "https://coda.api.rime.ai/"),
      voice: env("RIME_VOICE", "luna"),
      spanishVoice: env("RIME_SPANISH_VOICE", "nieve"), // US-Spanish voice
      samplingRate: Number(env("RIME_SAMPLING_RATE", "8000")),
    },
    azure: {
      key: env("AZURE_SPEECH_KEY"),
      region: env("AZURE_SPEECH_REGION", "eastus"),
      // Multilingual voices speak English and Spanish; HD variants look like "en-US-Ava:DragonHDLatestNeural"
      voice: env("AZURE_VOICE", "en-US-AvaMultilingualNeural"),
      spanishVoice: env("AZURE_SPANISH_VOICE", "en-US-AvaMultilingualNeural"),
    },
    /** Default voice for the chosen provider, as stored in calls ("rime:luna", "aura-2-helena-en", ...). */
    get voice(): string {
      if (ttsProvider === "rime") return prefixed("rime", this.rime.voice);
      if (ttsProvider === "azure") return prefixed("azure", this.azure.voice);
      return env("DEEPGRAM_VOICE", "aura-2-helena-en");
    },
    /** Voice used for Spanish-enabled clinics (Pro). */
    get spanishVoice(): string {
      if (ttsProvider === "rime") return prefixed("rime", this.rime.spanishVoice);
      if (ttsProvider === "azure") return prefixed("azure", this.azure.spanishVoice);
      return env("SPANISH_VOICE", "aura-2-selena-es");
    },
  },

  // A lookup (availability, booking...) that takes longer than this is treated as failed, and the AI offers a callback
  toolTimeoutMs: Number(env("TOOL_TIMEOUT_MS", "6000")),
  // Call quality alerts: a reply slower than this, or silence longer than this, marks the call for review
  quality: {
    slowReplyMs: Number(env("SLOW_REPLY_MS", "2500")),
    deadAirMs: Number(env("DEAD_AIR_MS", "4000")),
  },

  maxCallSeconds: Number(env("MAX_CALL_SECONDS", "900")),
  shutdownGraceMs: Number(env("SHUTDOWN_GRACE_MS", "120000")),
  allowUnsignedWebhooks: env("ALLOW_UNSIGNED_WEBHOOKS", "false").toLowerCase() === "true",
  logLevel: env("LOG_LEVEL", "info"),
  // HIPAA: vendors you have a signed BAA with (comma-separated, e.g. deepgram,openai)
  baaSigned: env("BAA_SIGNED").toLowerCase().split(",").map((v) => v.trim()).filter(Boolean),
  enforceBaaCheck: env("ENFORCE_BAA_CHECK", "false").toLowerCase() === "true",
  demoMode: env("DEMO_MODE") === "1",
};

/** Vendors that receive call audio or transcripts with the current settings. */
export function phiVendors(): string[] {
  const llm = /openai\.azure\.com/.test(config.llm.baseUrl) ? "azure" : /api\.openai\.com/.test(config.llm.baseUrl) ? "openai" : config.llm.provider;
  return [...new Set(["deepgram", llm, config.tts.provider])];
}

export function enforceVoiceProductionSecurity(): void {
  const isProdLike = config.env === "production" || config.publicUrl.startsWith("https://");
  if (!isProdLike) return;
  const problems: string[] = [];
  if (!config.plivo.authId || !config.plivo.authToken) problems.push("PLIVO_AUTH_ID/PLIVO_AUTH_TOKEN required");
  if (!config.plivo.verifySignature || config.allowUnsignedWebhooks) problems.push("Plivo webhook signature verification must be enabled");
  if (!config.publicUrl.startsWith("https://")) problems.push("PUBLIC_URL must use https://");
  if (config.internalApiKey.length < 32) problems.push("INTERNAL_API_KEY must be at least 32 characters");
  if (!config.deepgram.apiKey) problems.push("DEEPGRAM_API_KEY required");
  if (!config.llm.apiKey) problems.push("LLM API key required");
  if (config.tts.provider === "rime" && !config.tts.rime.apiKey) problems.push("RIME_API_KEY required for TTS_PROVIDER=rime");
  if (config.tts.provider === "azure" && !config.tts.azure.key) problems.push("AZURE_SPEECH_KEY required for TTS_PROVIDER=azure");
  if (!config.demoMode) {
    if (config.llm.provider === "xai" || /api\.x\.ai/.test(config.llm.baseUrl)) {
      problems.push("xAI has no BAA: use LLM_PROVIDER=openai (with a BAA) for clinic lines, or DEMO_MODE=1 for demo lines");
    }
    const missing = phiVendors().filter((v) => !config.baaSigned.includes(v));
    if (missing.length) {
      const msg = `BAA_SIGNED missing vendors (${missing.join(", ")}). Set BAA_SIGNED=${phiVendors().join(",")} once BAAs are signed.`;
      if (config.enforceBaaCheck) problems.push(msg);
      else console.warn(`[security] WARNING: ${msg}`);
    }
  }
  if (problems.length) throw new Error(`Voice production security check failed: ${problems.join("; ")}`);
}
