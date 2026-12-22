// Text-to-speech as 8 kHz mu-law (the format Plivo plays) — no external transcoding.
//
//  * Providers: Deepgram (Aura / Flux, streaming WebSocket), Rime (Coda / Mist, HTTPS) and Azure AI Speech
//    (neural / HD voices, HTTPS). The provider is picked from the voice name: "rime:<speaker>",
//    "azure:<voice>", anything else is a Deepgram voice. TTS_PROVIDER sets the default (see config.ts).
//  * HTTPS providers stream each sentence as it is synthesized; the next sentence is requested while the
//    previous one is still playing (speakAhead), so there is no gap between sentences.
//
//  * Flux voices (flux-*) use Deepgram /v2/speak (REST + WebSocket); Aura voices use /v1/speak.
//  * TtsStream: one WebSocket per call. Sentences can be batched into one breath (speakChunk + flush)
//    so cross-sentence prosody stays natural while audio still streams immediately. Barge-in sends "Clear".
//  * cachedAudio: fixed phrases (greeting, "let me check") are synthesized once and reused, so they
//    play instantly.
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { config } from "./config";
import { log } from "./log";

export type TtsProvider = "deepgram" | "rime" | "azure";

/** Which vendor speaks this voice. */
export function providerOf(voice: string): TtsProvider {
  if (/^rime:/i.test(voice)) return "rime";
  if (/^azure:/i.test(voice)) return "azure";
  return "deepgram";
}
const bareVoice = (voice: string) => voice.replace(/^(rime|azure):/i, "");

/** True when the provider for this voice has its key configured. */
export function hasTtsKey(voice: string = config.tts.voice): boolean {
  const p = providerOf(voice);
  return p === "rime" ? !!config.tts.rime.apiKey : p === "azure" ? !!config.tts.azure.key : !!config.deepgram.apiKey;
}

export const isFluxVoice = (voice: string = config.tts.voice): boolean => /^flux-/i.test(voice);

export function ttsApiEndpoint(voice: string = config.tts.voice): string {
  const base = config.deepgram.apiUrl.replace(/\/+$/, "");
  if (isFluxVoice(voice)) {
    const v2Base = /\/v1$/i.test(base) ? base.replace(/\/v1$/i, "/v2") : base;
    return `${v2Base}/speak`;
  }
  return `${base}/speak`;
}

export function ttsWsEndpoint(voice: string = config.tts.voice): string {
  const base = config.deepgram.wsUrl.replace(/\/listen$/, "");
  if (isFluxVoice(voice)) {
    const v2Base = /\/v1$/i.test(base) ? base.replace(/\/v1$/i, "/v2") : base;
    return `${v2Base}/speak`;
  }
  return `${base}/speak`;
}

const query = (voice: string = config.tts.voice) => {
  const q = new URLSearchParams({
    model: voice, encoding: "mulaw", sample_rate: "8000", mip_opt_out: "true",
  });
  if (config.tts.speed !== 1) q.set("speed", String(config.tts.speed));
  if (isFluxVoice(voice) && config.tts.expressivity !== null && Number.isFinite(config.tts.expressivity)) {
    q.set("expressivity", String(config.tts.expressivity));
  }
  return q;
};

/** Strip markdown formatting characters (*, _, `) before speaking or matching end-of-turn cues. */
export function cleanSpeechText(text: string): string {
  return text.replace(/[*_`~]/g, "");
}

/** Normalize times/abbreviations into natural spoken text before TTS (P1-9). */
export function toSpeech(text: string): string {
  // Keep a sentence-ending period after "a.m." / "p.m." so the voice still pauses there
  const end = (rest: string, dot: string) => (dot && /^\s*($|[A-Z])/.test(rest) ? "." : "");
  return cleanSpeechText(text)
    .replace(/\b(\d{1,2}):00\s*([ap])\.?m(\.?)/gi, (_, h, ap, dot, off, all) => `${h} ${ap.toUpperCase()} M${end(all.slice(off + _.length), dot)}`)
    .replace(/\b(\d{1,2}):(\d{2})\s*([ap])\.?m(\.?)/gi, (_, h, m, ap, dot, off, all) => `${h} ${m} ${ap.toUpperCase()} M${end(all.slice(off + _.length), dot)}`)
    .replace(/\ba\.m\./gi, "A M")
    .replace(/\bp\.m\./gi, "P M");
}

async function* readBody(r: Response): AsyncGenerator<Buffer> {
  const reader = r.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.length) yield Buffer.from(value);
  }
}

const xmlEscape = (t: string) => t.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]!));

/** Azure voice names carry their locale ("en-US-AvaMultilingualNeural", "es-US-PalomaNeural"). */
const azureLocale = (voice: string) => voice.match(/^([a-z]{2}-[A-Z]{2})/)?.[1] ?? "en-US";

/** Request for one sentence, per provider (exported for tests). */
export function buildTtsRequest(text: string, voice: string): { url: string; init: RequestInit } {
  const spoken = toSpeech(cleanSpeechText(text)).trim();
  const v = bareVoice(voice);
  switch (providerOf(voice)) {
    case "rime": {
      const spanish = v === bareVoice(config.tts.rime.spanishVoice) && config.tts.rime.spanishVoice !== config.tts.rime.voice;
      const body: Record<string, unknown> = {
        text: spoken,
        speaker: v,
        lang: spanish ? "es" : "en",
        samplingRate: config.tts.rime.samplingRate,
      };
      // Rime Coda uses timeScaleFactor > 1.0 to slow down speech gently
      if (config.tts.speed !== 1) body.timeScaleFactor = Number((1 / config.tts.speed).toFixed(2));
      return {
        url: config.tts.rime.url,
        init: {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.tts.rime.apiKey}`,
            "Content-Type": "application/json",
            Accept: "audio/PCMU", // mu-law, what Plivo plays
          },
          body: JSON.stringify(body),
        },
      };
    }
    case "azure": {
      const ratePct = Math.round((config.tts.speed - 1) * 100);
      const inner = config.tts.speed !== 1
        ? `<prosody rate="${ratePct >= 0 ? "+" : ""}${ratePct}%">${xmlEscape(spoken)}</prosody>`
        : xmlEscape(spoken);
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${azureLocale(v)}">`
        + `<voice name="${xmlEscape(v)}">${inner}</voice></speak>`;
      return {
        url: `https://${config.tts.azure.region}.tts.speech.microsoft.com/cognitiveservices/v1`,
        init: {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": config.tts.azure.key,
            "Content-Type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": "raw-8khz-8bit-mono-mulaw",
            "User-Agent": "dental-ai-receptionist",
          },
          body: ssml,
        },
      };
    }
    default: {
      const q = query(voice);
      q.set("container", "none");
      return {
        url: `${ttsApiEndpoint(voice)}?${q}`,
        init: {
          method: "POST",
          headers: { Authorization: `Token ${config.deepgram.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: spoken }),
        },
      };
    }
  }
}

/** One-shot synthesis over HTTPS (cached phrases, HTTPS providers, and the Deepgram fallback). */
export async function* speak(text: string, signal: AbortSignal, voice: string = config.tts.voice): AsyncGenerator<Buffer> {
  const { url, init } = buildTtsRequest(text, voice);
  const r = await fetch(url, { ...init, signal });
  if (!r.ok || !r.body) throw new Error(`${providerOf(voice)} TTS failed (${r.status})`);
  yield* readBody(r);
}

/**
 * Start synthesizing now and buffer the audio, so it is ready the moment the previous sentence finishes.
 * Returns an iterator that replays what has arrived and then follows the live stream.
 */
export function speakAhead(text: string, signal: AbortSignal, voice: string = config.tts.voice): AsyncIterable<Buffer> {
  const chunks: Buffer[] = [];
  let done = false;
  let error: Error | null = null;
  let wake: (() => void) | null = null;
  const notify = () => { const w = wake; wake = null; w?.(); };
  (async () => {
    try {
      for await (const c of speak(text, signal, voice)) { chunks.push(c); notify(); }
    } catch (e) {
      error = e as Error;
    } finally {
      done = true;
      notify();
    }
  })();
  return {
    async *[Symbol.asyncIterator]() {
      let i = 0;
      for (;;) {
        if (i < chunks.length) { yield chunks[i++]; continue; }
        if (done) { if (error && !signal.aborted) throw error; return; }
        await new Promise<void>((r) => (wake = r));
      }
    },
  };
}

// ---------------- phrase cache ----------------
const cache = new Map<string, Promise<Buffer>>();
const MAX_CACHE = 300;

/** Audio for a fixed phrase, synthesized once per voice and kept in memory. */
export function cachedAudio(text: string, voice: string = config.tts.voice): Promise<Buffer> {
  const key = `${voice}|${text}`;
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const parts: Buffer[] = [];
      for await (const c of speak(text, AbortSignal.timeout(10_000), voice)) parts.push(c);
      return Buffer.concat(parts);
    })();
    p.catch(() => cache.delete(key));
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
    cache.set(key, p);
  }
  return p;
}

// Short bridges a person says before looking something up. Chosen per tool, rotated so they don't repeat.
export const FILLERS: Record<string, string[]> = {
  check_availability: ["Let me check what's open.", "Sure, let me take a look.", "One sec, let me check the schedule."],
  book_appointment: ["Perfect, let me book that.", "Great, one moment while I put that in.", "Okay, booking that now."],
  verify_caller: ["Thanks, one moment.", "Got it, let me pull that up.", "Thank you, one sec."],
  find_my_appointments: ["Let me pull that up.", "One moment.", "Sure, let me look."],
  reschedule_appointment: ["Okay, moving that now.", "Sure, one moment.", "Got it, let me change that."],
  cancel_appointment: ["Okay, one moment.", "Sure, let me take care of that."],
  default: ["One moment.", "Sure, one sec.", "Okay, just a moment."],
};

// Said only if the LLM is slow to start answering, like a person going "mm-hmm" while they think
export const THINKING = ["Mm-hmm.", "Okay.", "Sure.", "Alright."];

// Said if the caller speaks while a lookup is still running ("hello? are you there?")
export const STILL_HERE = "Yes, I'm here. Just checking that for you.";
// Said if a reply fails (LLM or network error), so the caller never hears dead air
export const TROUBLE = "Sorry, I'm having a little trouble on my end. Could you say that one more time?";

/** Clear cached phrases (all or for a specific voice) so greetings/fillers regenerate with the active voice. */
export function clearAudioCache(voice?: string): void {
  if (!voice) { cache.clear(); return; }
  const prefix = `${voice}|`;
  for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k);
}

/** Warm the cache at start-up (or after a voice change) so the first caller doesn't wait. */
export function warmFillers(voice: string = config.tts.voice, extraGreetings: string[] = []): void {
  if (!hasTtsKey(voice)) return;
  const all = new Set([...Object.values(FILLERS).flat(), ...THINKING, STILL_HERE, TROUBLE, ...extraGreetings]);
  for (const t of all) cachedAudio(t, voice).catch(() => {});
}

/** Regenerate greeting and filler cache for the given voice (defaults to configured voice). */
export async function regenerateAudioCache(voice: string = config.tts.voice, greetings: string[] = []): Promise<void> {
  clearAudioCache();
  if (!hasTtsKey(voice)) return;
  const all = new Set([...Object.values(FILLERS).flat(), ...THINKING, STILL_HERE, TROUBLE, ...greetings]);
  await Promise.allSettled([...all].map((t) => cachedAudio(t, voice)));
}

// ---------------- streaming socket ----------------
export interface TtsEvents { audio: [chunk: Buffer]; error: [err: Error] }

export class TtsStream extends EventEmitter<TtsEvents> {
  private ws: WebSocket | null = null;
  private open = false;
  private failed = false;
  private clearing = false;
  private bufferedCount = 0;
  private waiters: Array<() => void> = [];
  private outbox: string[] = [];
  private clearTimer: NodeJS.Timeout | undefined;

  constructor(private readonly voice: string = config.tts.voice) { super(); }

  connect(): void {
    // Only Deepgram has a streaming socket here; for Rime / Azure the call uses HTTPS per sentence (speakAhead).
    if (providerOf(this.voice) !== "deepgram") { this.failed = true; return; }
    const ws = new WebSocket(`${ttsWsEndpoint(this.voice)}?${query(this.voice)}`, {
      headers: { Authorization: `Token ${config.deepgram.apiKey}` },
    });
    this.ws = ws;
    ws.on("open", () => {
      this.open = true;
      for (const m of this.outbox.splice(0)) ws.send(m);
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        if (!this.clearing) this.emit("audio", data as Buffer);
        return;
      }
      let m: any;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (m.type === "Flushed") {
        this.waiters.shift()?.();
      } else if (m.type === "Cleared") {
        this.clearing = false;
        clearTimeout(this.clearTimer);
      } else if (m.type === "Audio" && (m.data || m.audio)) {
        if (!this.clearing) {
          const buf = Buffer.from(m.data ?? m.audio, "base64");
          if (buf.length) this.emit("audio", buf);
        }
      } else if (m.type === "Metadata") {
        log.debug("tts stream metadata", { model: m.model_name ?? this.voice, requestId: m.request_id });
      } else if (m.type === "Warning") {
        log.warn("tts stream warning", { code: m.err_code ?? m.code, msg: m.err_msg ?? m.message });
      } else if (m.type === "Error") {
        log.warn("tts stream error", { code: m.err_code ?? m.code, msg: m.err_msg ?? m.message ?? m.description });
        this.waiters.shift()?.();
      }
    });
    const fail = (e?: Error) => {
      if (this.failed) return;
      this.failed = true;
      this.open = false;
      for (const w of this.waiters.splice(0)) w();
      if (e) this.emit("error", e);
    };
    ws.on("error", (e) => fail(e as Error));
    ws.on("close", () => fail());
  }

  /** True when the socket can't be used (caller should fall back to HTTPS synthesis). */
  get unavailable(): boolean { return this.failed || !this.ws; }

  private send(obj: unknown) {
    const m = JSON.stringify(obj);
    if (this.open && this.ws?.readyState === WebSocket.OPEN) this.ws.send(m);
    else this.outbox.push(m);
  }

  /** Queue a sentence cleanly without flushing yet, so adjacent sentences keep continuous prosody. */
  speakChunk(text: string): void {
    const spoken = toSpeech(cleanSpeechText(text)).trim();
    if (!spoken || this.unavailable) return;
    this.bufferedCount++;
    this.send({ type: "Speak", text: spoken });
  }

  /** Flush buffered sentences and resolve when all synthesized audio has arrived. */
  flush(): Promise<void> {
    if (this.unavailable || this.bufferedCount === 0) return Promise.resolve();
    this.bufferedCount = 0;
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      this.send({ type: "Flush" });
      // Never hang a call on a lost reply
      setTimeout(resolve, 15_000).unref();
    });
  }

  /** Synthesize a sentence immediately; resolves when all its audio has been received. */
  say(text: string): Promise<void> {
    const before = this.bufferedCount;
    this.speakChunk(text);
    if (this.bufferedCount === before) return Promise.resolve();
    return this.flush();
  }

  /** Barge-in: drop anything not yet received. */
  clear(): void {
    if (this.unavailable) return;
    this.clearing = true; // drop late audio from the cut-off reply until Deepgram confirms "Cleared"
    this.bufferedCount = 0;
    this.outbox = this.outbox.filter((m) => !m.includes('"Speak"') && !m.includes('"Flush"'));
    for (const w of this.waiters.splice(0)) w();
    this.send({ type: "Clear" });
    clearTimeout(this.clearTimer);
    this.clearTimer = setTimeout(() => (this.clearing = false), 1500);
  }

  close(): void {
    try {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "Close" }));
      this.ws?.close();
    } catch { /* ignore */ }
    this.failed = true;
  }
}
