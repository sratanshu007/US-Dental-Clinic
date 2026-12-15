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
    // Silence (ms) that ends the caller's turn. Too low and the AI talks over people who pause to think.
    endpointingMs: Number(env("ENDPOINTING_MS", "600")),
    // Extra wait when the caller seems mid-sentence ("my name is...", "um", "and")
    incompleteWaitMs: Number(env("INCOMPLETE_WAIT_MS", "1000")),
    // If no reply audio has started this long after the caller stopped, say a quick "Mm-hmm." (0 = off).
    // Off by default: on real calls it can sound like the AI is cutting in.
    thinkingAckMs: Number(env("THINKING_ACK_MS", "0")),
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
};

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
  if (problems.length) throw new Error(`Voice production security check failed: ${problems.join("; ")}`);
}
