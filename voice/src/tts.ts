// Deepgram Flux / Aura text-to-speech as 8 kHz mu-law (the format Plivo plays) — no transcoding anywhere.
//
//  * Flux voices (flux-*) use Deepgram /v2/speak (REST + WebSocket); Aura voices use /v1/speak.
//  * TtsStream: one WebSocket per call. Sentences are sent as soon as the LLM finishes them and audio
//    streams back immediately, with no new HTTPS connection per sentence. Barge-in sends "Clear".
//  * cachedAudio: fixed phrases (greeting, "let me check") are synthesized once and reused, so they
//    play instantly.
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { config } from "./config";
import { log } from "./log";

export const isFluxVoice = (voice: string = config.deepgram.voice): boolean => /^flux-/i.test(voice);

export function ttsApiEndpoint(voice: string = config.deepgram.voice): string {
  const base = config.deepgram.apiUrl.replace(/\/+$/, "");
  if (isFluxVoice(voice)) {
    const v2Base = /\/v1$/i.test(base) ? base.replace(/\/v1$/i, "/v2") : base;
    return `${v2Base}/speak`;
  }
  return `${base}/speak`;
}

export function ttsWsEndpoint(voice: string = config.deepgram.voice): string {
  const base = config.deepgram.wsUrl.replace(/\/listen$/, "");
  if (isFluxVoice(voice)) {
    const v2Base = /\/v1$/i.test(base) ? base.replace(/\/v1$/i, "/v2") : base;
    return `${v2Base}/speak`;
  }
  return `${base}/speak`;
}

const query = (voice: string = config.deepgram.voice) => new URLSearchParams({
  model: voice, encoding: "mulaw", sample_rate: "8000", mip_opt_out: "true",
});

/** One-shot synthesis over HTTPS (used for cached phrases and as a fallback). */
export async function* speak(text: string, signal: AbortSignal, voice: string = config.deepgram.voice): AsyncGenerator<Buffer> {
  const q = query(voice);
  q.set("container", "none");
  const r = await fetch(`${ttsApiEndpoint(voice)}?${q}`, {
    method: "POST",
    headers: { Authorization: `Token ${config.deepgram.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal,
  });
  if (!r.ok || !r.body) throw new Error(`Deepgram TTS failed (${r.status})`);
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.length) yield Buffer.from(value);
  }
}

// ---------------- phrase cache ----------------
const cache = new Map<string, Promise<Buffer>>();
const MAX_CACHE = 300;

/** Audio for a fixed phrase, synthesized once per voice and kept in memory. */
export function cachedAudio(text: string, voice: string = config.deepgram.voice): Promise<Buffer> {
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
export function warmFillers(voice: string = config.deepgram.voice, extraGreetings: string[] = []): void {
  if (!config.deepgram.apiKey) return;
  const all = new Set([...Object.values(FILLERS).flat(), ...THINKING, STILL_HERE, TROUBLE, ...extraGreetings]);
  for (const t of all) cachedAudio(t, voice).catch(() => {});
}

/** Regenerate greeting and filler cache for the given voice (defaults to configured Sienna Flux voice). */
export async function regenerateAudioCache(voice: string = config.deepgram.voice, greetings: string[] = []): Promise<void> {
  clearAudioCache();
  if (!config.deepgram.apiKey) return;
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
  private waiters: Array<{ resolve: (ok: boolean) => void; timer: NodeJS.Timeout }> = [];
  private outbox: string[] = [];
  private clearTimer: NodeJS.Timeout | undefined;

  constructor(private readonly voice: string = config.deepgram.voice) { super(); }

  private resolveNext(ok: boolean) {
    const w = this.waiters.shift();
    if (!w) return;
    clearTimeout(w.timer);
    w.resolve(ok);
  }

  private resolveAll(ok: boolean) {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve(ok);
    }
  }

  connect(): void {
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
        this.resolveNext(true);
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
        this.resolveNext(false);
      }
    });
    const fail = (e?: Error) => {
      if (this.failed) return;
      this.failed = true;
      this.open = false;
      this.resolveAll(false);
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

  /** Synthesize a sentence; resolves true when flushed, false if socket failed. */
  say(text: string): Promise<boolean> {
    if (this.unavailable) return Promise.resolve(false);
    this.clearing = false;
    clearTimeout(this.clearTimer);
    return new Promise<boolean>((resolve) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve(false);
        }, 15_000),
      };
      entry.timer.unref();
      this.waiters.push(entry);
      this.send({ type: "Speak", text });
      this.send({ type: "Flush" });
    });
  }

  /** Barge-in: drop anything not yet received. */
  clear(): void {
    if (this.unavailable) return;
    this.clearing = true; // drop late audio from the cut-off reply until Deepgram confirms "Cleared"
    this.outbox = this.outbox.filter((m) => !m.includes('"Speak"') && !m.includes('"Flush"'));
    this.resolveAll(true);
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
