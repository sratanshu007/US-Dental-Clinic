// Voice agent settings (environment / .env). Every AI vendor here needs a signed BAA before real patient calls.
import "dotenv/config";

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}
const env = (name: string, fallback = "") => process.env[name] ?? fallback;

export function normalizeUrl(url: string): string {
  if (!url) return "";
  const trimmed = url.trim().replace(/\/$/, "");
  // Always respect explicit http:// or https:// scheme (critical for http://127.0.0.1:4010, VPS internal URLs, etc.)
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const bare = trimmed.split("/")[0];
  if (
    bare.startsWith("localhost") ||
    bare.startsWith("127.0.0.1") ||
    bare.startsWith("0.0.0.0") ||
    !bare.includes(".")
  ) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

const rawPublicUrl = env("PUBLIC_URL") || env("RENDER_EXTERNAL_URL") || "http://127.0.0.1:7860";
const rawApiUrl = env("API_URL") || env("BACKEND_API_URL") || "http://127.0.0.1:4010";
export const hasExplicitApiUrl = !!(env("API_URL") || env("BACKEND_API_URL"));

// Strictly pinned to OpenAI gpt-4o-mini - no fallback models or alternate providers
const llmApiKey = env("OPENAI_API_KEY");
const llmBaseUrl = "https://api.openai.com/v1";
const llmModel = "gpt-4o-mini";
const summaryModel = "gpt-4o-mini";

export const config = {
  env: env("NODE_ENV", "development"),
  port: Number(env("PORT", "7860")),
  // Public HTTPS URL of THIS service (Plivo calls it), e.g. https://voice.yourdomain.com
  publicUrl: normalizeUrl(rawPublicUrl),
  apiUrl: normalizeUrl(rawApiUrl),
  internalApiKey: req("INTERNAL_API_KEY"),

  plivo: {
    authId: env("PLIVO_AUTH_ID"),
    authToken: env("PLIVO_AUTH_TOKEN"),
    apiBase: env("PLIVO_API_BASE", "https://api.plivo.com").replace(/\/$/, ""),
    verifySignature: env("VERIFY_PLIVO_SIGNATURE", "true").toLowerCase() === "true",
  },

  llm: {
    provider: "openai",
    apiKey: llmApiKey,
    baseUrl: llmBaseUrl,
    model: llmModel,
    summaryModel,
    temperature: Number(env("LLM_TEMPERATURE", "0.4")),
    // Phone replies are short; keeps answers to 1-2 sentences while safely allowing full tool call JSON
    maxTokens: Number(env("LLM_MAX_TOKENS", "220")),
  },

  deepgram: {
    apiKey: env("DEEPGRAM_API_KEY"),
    // Overridable for tests / regional endpoints
    wsUrl: env("DEEPGRAM_WS_URL", "wss://api.deepgram.com/v1/listen"),
    ttsWsUrl: env("DEEPGRAM_TTS_WS_URL"),
    apiUrl: env("DEEPGRAM_API_URL", "https://api.deepgram.com/v1"),
    sttModel: env("DEEPGRAM_STT_MODEL", "nova-3"),
    sttLanguage: env("DEEPGRAM_STT_LANGUAGE", "en"),
    voice: env("DEEPGRAM_VOICE", "aura-2-thalia-en"),
    // Silence (ms) that ends the caller's turn — 650 ms avoids cutting callers off mid-thought
    endpointingMs: Number(env("ENDPOINTING_MS", "650")),
    // Extra wait when the caller seems mid-sentence ("my name is...", "um", "and") or reading a phone number
    incompleteWaitMs: Number(env("INCOMPLETE_WAIT_MS", "1000")),
    // Off by default (0 or >= 60000) so the AI never talks over the caller with unprompted "Mm-hmm"
    thinkingAckMs: Number(env("THINKING_ACK_MS", "0")),
  },

  demoMode: env("DEMO_MODE") === "1" || env("DEMO_MODE").toLowerCase() === "true",
  maxCallSeconds: Number(env("MAX_CALL_SECONDS", "900")),
  logLevel: env("LOG_LEVEL", "info"),
};
