// One phone call: Plivo audio -> Deepgram STT -> LLM (+tools) -> Deepgram TTS -> Plivo.
//
// Built to feel like talking to a person:
//  * Greeting plays instantly from cached audio (the session is fetched while the phone is still ringing).
//  * The caller's turn ends ~300 ms after they stop talking — but if they sound mid-sentence
//    ("my name is…", "um", "and") we wait a little longer instead of cutting in.
//  * The reply starts speaking as soon as its first sentence (or first clause) is written, over a
//    streaming TTS socket, while the rest is still being generated.
//  * Before a lookup the AI says a short bridge ("Let me check what's open.") so there's no dead air.
//  * "Okay", "uh-huh", "yeah" while the AI talks are treated as listening, not interruptions.
//    Real interruptions (2+ words) stop the AI immediately (barge-in).
//  * Plivo checkpoints tell us when audio has actually played, so hang-up/transfer never cut a sentence.
import crypto from "node:crypto";
import WebSocket from "ws";
import * as api from "./apiClient";
import type { Session } from "./apiClient";
import { config } from "./config";
import { chatStream, type Message, SentenceSplitter, summarize, type ToolCall } from "./llm";
import { log } from "./log";
import * as plivo from "./plivo";
import { buildPrompt, openingLine } from "./prompts";
import { DeepgramStt } from "./stt";
import { API_TOOLS, toolsFor, type ToolName } from "./tools";
import { cachedAudio, ERROR_FALLBACK, FILLERS, LOOKUP_REASSURE, speak, THINKING, TtsStream } from "./tts";

export interface CallInfo {
  direction: "INBOUND" | "OUTBOUND";
  from: string;
  to: string;
  taskId?: string;
  /** Started by the answer webhook so it's ready when audio connects */
  session?: Promise<Session>;
}

/** token -> staff number, read by /plivo/transfer-xml (short-lived) */
export const TRANSFER_TARGETS = new Map<string, { number: string; callerId?: string; at: number }>();

const MAX_TOOL_ROUNDS = 6;
const FILLER_TOOLS = new Set<ToolName>([
  "get_available_slots",
  "book_slot",
  "verify_caller",
  "find_my_appointments",
  "reschedule_appointment",
  "cancel_appointment",
]);

interface TranscriptEvent {
  kind: "context" | "tool" | "ai" | "caller";
  text: string;
}

function formatToolTranscript(name: ToolName, args: Record<string, unknown>, result: Record<string, any>): string | null {
  switch (name) {
    case "get_available_slots": {
      const part = args.partOfDay && args.partOfDay !== "any" ? String(args.partOfDay) : null;
      const scope = [args.date ? String(args.date) : null, part].filter(Boolean).join(", ") || "upcoming";
      const count = Array.isArray(result.slots) ? result.slots.length : 0;
      return `get_available_slots(${scope}) → ${count} open ${count === 1 ? "time" : "times"}`;
    }
    case "book_slot":
      return `book_slot → ${result.ok ? `${result.rebooked ? "rebooked" : "confirmed"}${result.when ? ` · ${result.when}` : ""}` : String(result.error ?? "unavailable")}`;
    case "verify_caller":
      return `verify_caller → ${result.verified ? "verified" : result.needs ? `needs ${result.needs}` : "not verified"}`;
    case "find_my_appointments":
      return `find_my_appointments → ${Array.isArray(result.appointments) ? result.appointments.length : 0} found`;
    case "reschedule_appointment":
      return `reschedule_appointment → ${result.ok ? `moved${result.when ? ` · ${result.when}` : ""}` : String(result.error ?? "failed")}`;
    case "cancel_appointment":
      return `cancel_appointment → ${result.ok ? "cancelled" : "failed"}`;
    case "confirm_appointment":
      return `confirm_appointment → ${result.ok ? "confirmed" : "failed"}`;
    case "save_inquiry":
      return `save_inquiry → ${result.ok ? "CRM lead + call-back task" : "failed"}`;
    case "save_feedback":
      return `save_feedback${args.rating ? `(rating: ${args.rating})` : ""} → ${result.ok ? "saved" : "failed"}`;
    case "save_patient_note":
      return `save_patient_note → ${result.ok ? "saved context" : "failed"}`;
    case "save_date_of_birth":
      return `save_date_of_birth → ${result.ok ? "saved" : "failed"}`;
    case "transfer_to_staff":
      return "transfer_to_staff → transferring";
    case "opt_out_calls":
      return "opt_out_calls → opted out";
    case "end_call":
      return null;
    default:
      return `${name} → ${result.ok === false ? "failed" : "done"}`;
  }
}
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const normalizeSpeech = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();

// "Listening noises" — not a real interruption while the AI is talking
const BACKCHANNEL = /^(ok(ay)?|k|yeah|yep|yes|uh[- ]?huh|mm[- ]?hmm|mhm|hmm|right|sure|alright|all right|got it|cool|great|i see|oh|ah|aha)[.!,]?$/i;
const PASSIVE_BACKCHANNEL = /^(uh[- ]?huh|mm[- ]?hmm|mhm|hmm)[.!,]?$/i;
// Pure line check-ins while a lookup is finishing
const CHECK_IN = /^(hello|hi|hey|are you there|you there|still there|can you hear me|hello there)[?.!,\s]*$/i;
// Sounds like they're not done yet (conjunctions, hesitations, phone prefixes)
const INCOMPLETE = /(\b(and|but|so|or|because|um+|uh+|uhh+|er+|like|my name is|my number is|phone number is|number is|call me at|it's|it is|i'm|i am|i want|i'd like|i need|can i|could i|what about|how about|tomorrow at|today at|around|between|the|a|to|for|at|on|with|is)|,)\s*$/i;

export function isEchoMatch(text: string, recentAiTexts: string[], isSpeakingOrRecent: boolean): boolean {
  if (!isSpeakingOrRecent) return false;
  const norm = normalizeSpeech(text);
  if (words(norm) < 2 || norm.length < 10) return false;
  // Never drop short real caller replies (slot picks, times, confirmations, numbers)
  if (
    norm.length < 24 &&
    /\b(am|pm|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|morning|afternoon|evening|yes|yeah|yep|sure|okay|book|name|number|\d+)\b/i.test(norm)
  ) {
    return false;
  }
  return recentAiTexts.some((ai) => ai.includes(norm) || (norm.length >= 18 && norm.includes(ai)));
}

export function shouldIgnoreBackchannel(
  text: string,
  state: { hasUserBuf: boolean; isAiTalking: boolean; isLlmGenerating: boolean; lastAiReply: string },
): boolean {
  if (state.hasUserBuf || !state.isAiTalking) return false;
  const t = text.trim();
  if (!BACKCHANNEL.test(t)) return false;
  if (PASSIVE_BACKCHANNEL.test(t)) return true;
  // Only drop "yes"/"sure"/"okay" while the LLM is mid-generation or the AI didn't just ask a question
  return state.isLlmGenerating || !/\?\s*$/.test(state.lastAiReply);
}

function looksIncomplete(buf: string): boolean {
  if (INCOMPLETE.test(buf)) return true;
  // Caller paused while reading a 10-digit US phone number (e.g. "210 555...")
  const digits = buf.replace(/\D/g, "");
  return digits.length >= 2 && digits.length < 10 && /\d/.test(buf.slice(-4));
}

function formatHumanWhen(raw: string): string {
  if (!raw) return "your scheduled time";
  if (!raw.includes("T") && !/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw;
  try {
    const d = new Date(raw);
    if (!isNaN(d.getTime())) {
      const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const dayName = days[d.getDay()];
      const monthName = months[d.getMonth()];
      const dateNum = d.getDate();
      let hours = d.getHours();
      const minutes = String(d.getMinutes()).padStart(2, "0");
      const ampm = hours >= 12 ? "PM" : "AM";
      hours = hours % 12 || 12;
      return `${dayName}, ${monthName} ${dateNum} at ${hours}:${minutes} ${ampm}`;
    }
  } catch {}
  return raw;
}

export class CallSession {
  private session!: Session;
  private messages: Message[] = [];
  private stt = new DeepgramStt();
  private tts = new TtsStream();
  private started = Date.now();
  private userBuf = "";
  private commitTimer: NodeJS.Timeout | null = null;
  private abort: AbortController | null = null;
  private responding: Promise<void> | null = null;
  private speaking = false; // audio queued at Plivo and not yet played
  private pendingCheckpoint: { name: string; resolve: () => void; timer: NodeJS.Timeout } | null = null;
  private ttsChain: Promise<void> = Promise.resolve();
  private bytesQueued = 0;
  private endRequested = false;
  private transferring = false;
  private finished = false;
  private maxTimer: NodeJS.Timeout | null = null;
  private seq = 0;
  private fillerTurn = 0;
  private turnEndedAt = 0; // for latency metrics
  private firstAudioLogged = true;
  private latencies: number[] = [];
  private thinkTimer: NodeJS.Timeout | null = null;
  private thinkTurn = 0;
  private isGreetingPlaying = false;
  private bookingCompleted = false;
  private sessionPromise: Promise<Session> | null = null;
  private lookupInFlight = false;
  private lookupReassured = false;
  private queuedDuringLookup: string[] = [];
  private recentAiTexts: string[] = [];
  private lastAiReply = "";
  private llmGenerating = false;
  private lastSpokeAt = 0;
  private playEpoch = 0;
  private transcriptEvents: TranscriptEvent[] = [];

  constructor(private ws: WebSocket, private streamId: string, private callUuid: string, private info: CallInfo) {}

  private async ensureRealSession(): Promise<void> {
    if (!this.session?.isDemoFallback) return;
    try {
      const recovered = await api.startCall(this.info.direction, this.info.from, this.info.to, this.callUuid, this.info.taskId, { timeoutMs: 4000 });
      if (!recovered.isDemoFallback) {
        this.session = recovered;
        log.info("recovered real API call session from demo fallback", { callId: recovered.callId });
      }
    } catch { /* best effort */ }
  }

  async start(): Promise<void> {
    // Open speech sockets right away, in parallel with fetching the session
    this.stt.connect();
    this.stt.on("error", (e) => {
      if (!this.finished) log.warn("stt error", { err: e.message, callId: this.session?.callId });
    });
    this.tts.connect();
    this.tts.on("audio", (chunk) => this.playAudio(chunk));
    this.tts.on("error", (e) => log.warn("tts stream unavailable, using HTTPS", { err: e.message }));
    this.ws.on("message", (raw) => this.onPlivoMessage(raw.toString()));
    this.ws.on("close", () => void this.finish("caller hung up"));

    this.sessionPromise = this.info.session ?? api.startCall(this.info.direction, this.info.from, this.info.to, this.callUuid, this.info.taskId);
    try {
      this.session = await this.sessionPromise;
    } catch (e) {
      log.error("could not start call session", { err: (e as Error).message });
      try { this.stt.close(); } catch {}
      try { this.tts.close(); } catch {}
      try { this.ws.close(); } catch {}
      return;
    }
    log.info("call started", {
      callId: this.session.callId,
      purpose: this.session.purpose,
      direction: this.info.direction,
      persisted: !this.session.isDemoFallback,
    });
    if (this.session.purpose === "NO_SHOW_REBOOK") {
      this.transcriptEvents.push({
        kind: "context",
        text: `Outbound call${this.session.missedAppointment?.when ? ` — missed ${this.session.missedAppointment.when}` : " — no-show rebook"}`,
      });
    } else if (this.session.purpose === "FEEDBACK") {
      this.transcriptEvents.push({
        kind: "context",
        text: `Outbound feedback call${this.session.missedAppointment?.when ? ` — visited ${this.session.missedAppointment.when}` : ""}`,
      });
    } else if (this.session.memory?.openInquiry?.interest) {
      this.transcriptEvents.push({
        kind: "context",
        text: `Prior CRM context: ${String(this.session.memory.openInquiry.interest)}`,
      });
    }
    this.messages.push({ role: "system", content: buildPrompt(this.session) });

    this.stt.on("interim", (text) => {
      if (this.endRequested || this.finished) return; // call is ending, ignore input
      this.cancelPendingCommit(); // still talking
      if (this.lookupInFlight) {
        // Never abort an active tool lookup when the caller speaks ("Hello?"); just silence any filler audio
        if (this.speaking && words(text) >= 2 && !BACKCHANNEL.test(text.trim())) {
          this.tts.clear();
          this.clearAudio();
        }
        return;
      }
      // Only barge in from interim speech while AI audio is actively playing (never abort a pending LLM reply on interim noise)
      if (this.speaking && !this.isGreetingPlaying && words(text) >= 2 && !BACKCHANNEL.test(text.trim())) {
        if (!this.isLikelyEcho(text)) this.interrupt();
      }
    });
    this.stt.on("final", (text, speechFinal) => {
      // Once end_call is requested, ignore ALL further caller input — call is ending
      if (this.endRequested || this.finished) return;
      if (text) {
        this.cancelPendingCommit();
        const t = text.trim();
        if (this.isLikelyEcho(t)) {
          log.debug("dropped acoustic echo", { text: t, callId: this.session?.callId });
          return;
        }
        if (this.lookupInFlight) {
          if (BACKCHANNEL.test(t)) return;
          this.queuedDuringLookup.push(t);
          if (this.speaking) {
            this.tts.clear();
            this.clearAudio();
          }
          if (!this.lookupReassured) {
            this.lookupReassured = true;
            this.recordAiText(LOOKUP_REASSURE);
            cachedAudio(LOOKUP_REASSURE)
              .then((a) => { if (!this.finished && !this.endRequested && this.lookupInFlight) this.playAudio(a); })
              .catch(() => {});
          }
          return;
        }
        if (
          shouldIgnoreBackchannel(t, {
            hasUserBuf: !!this.userBuf,
            isAiTalking: this.isAiTalking(),
            isLlmGenerating: this.llmGenerating,
            lastAiReply: this.lastAiReply,
          })
        ) {
          return;
        }
        if (this.isGreetingPlaying) {
          // While opening greeting is playing, ignore single-word noise/backchannels.
          // If caller clearly speaks 2+ non-backchannel words, stop greeting and capture their request.
          if (words(t) >= 2 && !BACKCHANNEL.test(t)) {
            this.isGreetingPlaying = false;
            this.interrupt();
            this.userBuf = `${this.userBuf} ${t}`.trim();
          } else {
            return;
          }
        } else {
          if (this.isAiTalking() && words(t) >= 2 && !BACKCHANNEL.test(t)) this.interrupt();
          this.userBuf = `${this.userBuf} ${t}`.trim();
        }
      }
      if (speechFinal && !this.isGreetingPlaying && !this.lookupInFlight) this.scheduleCommit();
    });
    this.stt.on("utteranceEnd", () => {
      if (!this.isGreetingPlaying && !this.endRequested && !this.lookupInFlight) this.commitUserTurn();
    });
    this.stt.on("error", (e) => {
      if (!this.finished) log.warn("stt error", { err: e.message, callId: this.session.callId });
    });

    this.maxTimer = setTimeout(() => {
      log.warn("call hit max duration", { callId: this.session.callId });
      void this.hangup();
    }, config.maxCallSeconds * 1000);

    // Greet immediately from cached audio — no LLM round trip for the first words
    const opening = openingLine(this.session);
    this.messages.push({ role: "assistant", content: opening });
    this.transcriptEvents.push({ kind: "ai", text: opening });
    this.lastAiReply = opening;
    this.recordAiText(opening);
    try {
      this.isGreetingPlaying = true;
      this.playAudio(await cachedAudio(opening));
      this.waitPlayed().finally(() => {
        if (this.isGreetingPlaying) {
          this.isGreetingPlaying = false;
          this.userBuf = ""; // Clear any background noise or acoustic echo that occurred during greeting
        }
      });
    } catch (e) {
      this.isGreetingPlaying = false;
      this.userBuf = "";
      log.warn("greeting audio failed", { err: (e as Error).message });
    }
  }

  // ---------------- Plivo media stream ----------------

  private onPlivoMessage(raw: string) {
    let m: any;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.event === "media" && m.media?.payload) {
      if (m.media.track && m.media.track !== "inbound") return;
      this.stt.send(Buffer.from(m.media.payload, "base64"));
    } else if (m.event === "playedStream" || m.event === "checkpoint") {
      const cp = this.pendingCheckpoint;
      if (cp && (!m.name || m.name === cp.name)) cp.resolve();
    } else if (m.event === "stop") {
      void this.finish("stream stopped");
    }
  }

  private sendPlivo(obj: unknown) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  private recordAiText(text: string) {
    const norm = normalizeSpeech(text);
    if (!norm) return;
    this.recentAiTexts.push(norm);
    if (this.recentAiTexts.length > 4) this.recentAiTexts.shift();
  }

  private isLikelyEcho(text: string): boolean {
    const active = this.speaking || Date.now() - this.lastSpokeAt <= 2500;
    return isEchoMatch(text, this.recentAiTexts, active);
  }

  private playAudio(chunk: Buffer) {
    if (!chunk.length) return;
    if (this.thinkTimer) { clearTimeout(this.thinkTimer); this.thinkTimer = null; }
    if (!this.firstAudioLogged && this.turnEndedAt) {
      this.firstAudioLogged = true;
      const ms = Date.now() - this.turnEndedAt;
      this.latencies.push(ms);
      log.info("reply latency", { ms, callId: this.session?.callId });
    }
    this.playEpoch++;
    this.lastSpokeAt = Date.now();
    this.bytesQueued += chunk.length;
    this.speaking = true;
    this.sendPlivo({ event: "playAudio", media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload: chunk.toString("base64") } });
  }

  private clearAudio() {
    this.playEpoch++;
    this.sendPlivo({ event: "clearAudio", streamId: this.streamId });
    this.speaking = false;
    this.bytesQueued = 0;
    this.lastSpokeAt = Date.now();
    if (this.pendingCheckpoint) { clearTimeout(this.pendingCheckpoint.timer); this.pendingCheckpoint.resolve(); }
  }

  /** Resolves when everything queued so far has been played (or a safe estimate passes). */
  private waitPlayed(): Promise<void> {
    if (!this.speaking) return Promise.resolve();
    const name = `cp${++this.seq}`;
    const epochAtSend = this.playEpoch;
    const estimateMs = Math.ceil((this.bytesQueued / 8000) * 1000) + 400; // 8 kHz mu-law = 8000 bytes/s + 400ms network buffer
    return new Promise<void>((resolve) => {
      const done = () => {
        if (this.pendingCheckpoint?.name === name) this.pendingCheckpoint = null;
        clearTimeout(timer);
        if (this.playEpoch === epochAtSend) {
          this.speaking = false;
          this.bytesQueued = 0;
          this.lastSpokeAt = Date.now();
        }
        resolve();
      };
      const timer = setTimeout(done, estimateMs);
      this.pendingCheckpoint = { name, resolve: done, timer };
      this.sendPlivo({ event: "checkpoint", streamId: this.streamId, name });
    });
  }

  private isAiTalking() {
    return this.speaking || this.responding !== null;
  }

  // ---------------- turns ----------------

  private cancelPendingCommit() {
    if (this.commitTimer) { clearTimeout(this.commitTimer); this.commitTimer = null; }
  }

  /** End of speech: answer now, unless they sound mid-sentence — then give them a moment. */
  private scheduleCommit() {
    this.cancelPendingCommit();
    if (!this.userBuf) return;
    if (looksIncomplete(this.userBuf)) {
      this.commitTimer = setTimeout(() => this.commitUserTurn(), config.deepgram.incompleteWaitMs);
    } else {
      this.commitUserTurn();
    }
  }

  private commitUserTurn() {
    this.cancelPendingCommit();
    const text = this.userBuf.trim();
    if (!text || this.finished || this.transferring || this.endRequested || this.isGreetingPlaying || this.lookupInFlight) return;
    this.userBuf = "";
    if (/^[.,?!;:\s]+$/.test(text)) return;
    log.info("caller turn", { text, callId: this.session?.callId });
    if (this.responding) this.interrupt();
    this.lastAiReply = "";
    this.messages.push({ role: "user", content: text });
    this.transcriptEvents.push({ kind: "caller", text });
    this.turnEndedAt = Date.now();
    this.firstAudioLogged = false;
    this.respond();
  }

  /** Barge-in: stop generating and clear what Plivo hasn't played yet. */
  private interrupt() {
    if (this.endRequested || this.transferring || this.lookupInFlight) return; // never cancel goodbye, transfer, or active tool lookup
    if (this.thinkTimer) { clearTimeout(this.thinkTimer); this.thinkTimer = null; }
    if (!this.abort && !this.speaking) return;
    this.abort?.abort();
    this.abort = null;
    this.tts.clear();
    this.clearAudio();
    this.ttsChain = Promise.resolve();
  }

  private respond() {
    // Once end_call has been triggered, never start another LLM generation
    if (this.endRequested || this.finished || this.transferring) return;
    const ctrl = new AbortController();
    this.abort = ctrl;
    // A slow LLM shouldn't mean silence: after a beat, a short "Mm-hmm." like a person thinking (0 or >= 60s = off)
    if (this.thinkTimer) { clearTimeout(this.thinkTimer); this.thinkTimer = null; }
    if (config.deepgram.thinkingAckMs > 0 && config.deepgram.thinkingAckMs < 60_000 && this.turnEndedAt) {
      this.thinkTimer = setTimeout(() => {
        if (this.firstAudioLogged || ctrl.signal.aborted || this.finished || this.lookupInFlight) return;
        const text = THINKING[this.thinkTurn++ % THINKING.length];
        cachedAudio(text).then((a) => { if (!this.firstAudioLogged && !ctrl.signal.aborted) this.playAudio(a); }).catch(() => {});
      }, config.deepgram.thinkingAckMs);
    }
    const run = this.generate(ctrl.signal)
      .catch(async (e) => {
        if (!ctrl.signal.aborted && !this.finished && !this.endRequested) {
          log.error("response failed", { err: (e as Error).message, callId: this.session?.callId });
          try {
            this.recordAiText(ERROR_FALLBACK);
            const audio = await cachedAudio(ERROR_FALLBACK);
            if (!ctrl.signal.aborted && !this.finished) {
              this.playAudio(audio);
              this.messages.push({ role: "assistant", content: ERROR_FALLBACK });
              this.transcriptEvents.push({ kind: "ai", text: ERROR_FALLBACK });
              return;
            }
          } catch { /* fall back to queueSpeech */ }
          try {
            if (!ctrl.signal.aborted && !this.finished) {
              this.queueSpeech(ERROR_FALLBACK, ctrl.signal, []);
              this.messages.push({ role: "assistant", content: ERROR_FALLBACK });
              this.transcriptEvents.push({ kind: "ai", text: ERROR_FALLBACK });
            }
          } catch { /* best effort */ }
        }
      })
      .finally(() => {
        if (this.thinkTimer) { clearTimeout(this.thinkTimer); this.thinkTimer = null; }
        if (this.responding === run) this.responding = null;
        if (this.abort === ctrl) this.abort = null;
      });
    this.responding = run;
  }

  /** Speak one sentence: streaming socket when available, HTTPS otherwise. Sentences play in order. */
  private queueSpeech(sentence: string, signal: AbortSignal, spoken: string[]) {
    spoken.push(sentence);
    this.recordAiText(sentence);
    const speakHttps = async () => {
      if (signal.aborted || this.finished) return;
      try {
        for await (const chunk of speak(sentence, signal)) {
          if (signal.aborted || this.finished) return;
          this.playAudio(chunk);
        }
      } catch (e) {
        if (!signal.aborted) log.warn("tts failed", { err: (e as Error).message });
      }
    };
    if (!this.tts.unavailable) {
      // The socket keeps order itself; send right away so synthesis overlaps generation
      const p = this.tts.say(sentence);
      this.ttsChain = this.ttsChain.then(async () => {
        const res = await p;
        if (res === "failed") await speakHttps();
      });
      return;
    }
    this.ttsChain = this.ttsChain.then(speakHttps);
  }

  /** A short bridge phrase before a lookup, from cached audio (instant). */
  private async filler(tool: string, signal: AbortSignal): Promise<string | null> {
    const list = FILLERS[tool] ?? FILLERS.default;
    const text = list[this.fillerTurn++ % list.length];
    try {
      this.recordAiText(text);
      const audio = await cachedAudio(text);
      await this.ttsChain; // after anything already queued
      if (signal.aborted || this.queuedDuringLookup.length > 0) return null;
      this.playAudio(audio);
      return text;
    } catch { return null; }
  }

  private async generate(signal: AbortSignal): Promise<void> {
    const tools = toolsFor(this.session.purpose, !!this.session.clinic.transferNumber);
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const splitter = new SentenceSplitter();
      const spoken: string[] = [];
      let calls: ToolCall[] = [];
      let fullText = "";
      try {
        this.llmGenerating = true;
        for await (const ev of chatStream(this.messages, tools, signal)) {
          if (ev.type === "text") for (const s of splitter.push(ev.delta)) this.queueSpeech(s, signal, spoken);
          else { calls = ev.toolCalls; fullText = ev.text; }
        }
      } catch (e) {
        if (signal.aborted) {
          // Keep roughly what the caller heard so the AI knows it was cut off
          if (spoken.length) {
            const cutText = `${spoken.join(" ")} …`;
            this.messages.push({ role: "assistant", content: cutText });
            this.transcriptEvents.push({ kind: "ai", text: cutText });
          }
          return;
        }
        throw e;
      } finally {
        this.llmGenerating = false;
      }
      const tail = splitter.flush();
      if (tail) this.queueSpeech(tail, signal, spoken);
      if (signal.aborted) return;

      const replyText = fullText || spoken.join(" ");
      if (replyText) {
        this.lastAiReply = replyText;
        log.info("assistant reply", { reply: replyText, callId: this.session?.callId });
      }

      // No tool calls -> push final assistant text cleanly and check closing/post-booking hangup
      if (!calls.length) {
        if (replyText) {
          this.messages.push({ role: "assistant", content: replyText });
          this.transcriptEvents.push({ kind: "ai", text: replyText });
        }
        const isClosingGoodbye = /\b(goodbye|bye[- ]?bye|bye[!.]?$|have a (great|wonderful|good|nice) (day|evening|weekend)|take care[!.]?$)\b/i.test(replyText);
        if ((this.bookingCompleted && !/\?\s*$/.test(replyText)) || isClosingGoodbye) {
          log.info("auto-ending call after booking or goodbye", { bookingCompleted: this.bookingCompleted, isClosingGoodbye, callId: this.session?.callId });
          this.endRequested = true;
        }
        break;
      }

      if (fullText) {
        this.transcriptEvents.push({ kind: "ai", text: fullText });
      }

      const parsedCalls = calls.map((c) => {
        const name = c.function.name as ToolName;
        let args: Record<string, unknown> = {};
        try { args = c.function.arguments ? JSON.parse(c.function.arguments) : {}; } catch { /* bad JSON from model */ }
        return { call: c, name, args };
      });

      // Hold off barge-in aborts while real network lookups execute so OpenAI tool_calls history is NEVER corrupted
      const hasApiLookup = parsedCalls.some(
        (p) => API_TOOLS.has(p.name) || p.name === "transfer_to_staff",
      );
      if (hasApiLookup) {
        this.lookupInFlight = true;
        this.lookupReassured = false;
      }

      try {
        // Dead air while we look something up feels robotic: say a quick bridge if the AI didn't already.
        const lookup = parsedCalls.find((p) => FILLER_TOOLS.has(p.name));
        const fillerPromise = lookup && !spoken.length ? this.filler(lookup.name, signal) : Promise.resolve(null);

        let runAgain = false;
        let endToolCalled = false;
        let bookedNow = false;
        const toolNotes: Array<string | null> = new Array(parsedCalls.length).fill(null);
        const results = await Promise.all(parsedCalls.map(async ({ call: c, name, args }, idx) => {
          let result: Record<string, unknown>;
          if (API_TOOLS.has(name)) {
            if (this.session.isDemoFallback) {
              await this.ensureRealSession();
            }
            result = await api.tool(name, this.session.callId, args);
            log.info("tool", { name, ok: result.ok !== false, persisted: !result._fallback, callId: this.session.callId });
            runAgain = true;
            if (name === "book_slot") {
              if (result.ok === true) {
                this.bookingCompleted = true;
                bookedNow = true;
                if (this.session?.clinic?.smsEnabled !== false && result.smsSent !== true) {
                  this.sendBookingSms(args, result);
                }
              }
            }
          } else if (name === "end_call") {
            endToolCalled = true;
            result = { ok: true };
          } else if (name === "transfer_to_staff") {
            const r = await api.tool("transfer_requested", this.session.callId, args);
            if (r.transferNumber) {
              this.transferring = true;
              result = { ok: true, message: "Tell the caller you're connecting them now, in one short sentence. Say nothing else." };
              void this.transferAfterSpeech(String(r.transferNumber));
            } else {
              result = { ok: false, error: "Transfer not available. Use save_inquiry for a callback." };
            }
            runAgain = true;
          } else {
            result = { ok: false, error: `Unknown tool ${name}` };
            runAgain = true;
          }
          toolNotes[idx] = formatToolTranscript(name, args, result);
          return { role: "tool" as const, tool_call_id: c.id, content: JSON.stringify(result) };
        }));
        const fillerText = await fillerPromise;
        if (this.finished) return;

        for (const note of toolNotes) {
          if (note) this.transcriptEvents.push({ kind: "tool", text: note });
        }

        // Always push assistant (tool_calls) AND tool results atomically so history is never left unpaired
        this.messages.push({ role: "assistant", content: fullText || fillerText || null, tool_calls: calls });
        this.messages.push(...results);

        // If the AI invoked both book_slot and end_call before verbally confirming, speak confirmation first
        if (endToolCalled && !(bookedNow && !replyText)) {
          this.endRequested = true;
        }

        // Append substantive caller words spoken during lookup (ignore pure "hello?" check-ins so the AI delivers the tool answer)
        if (this.queuedDuringLookup.length > 0 && !this.endRequested) {
          const substantive = this.queuedDuringLookup
            .splice(0)
            .filter((q) => !CHECK_IN.test(q))
            .join(" ")
            .trim();
          if (substantive) {
            this.messages.push({ role: "user", content: substantive });
            this.transcriptEvents.push({ kind: "caller", text: substantive });
          }
        }

        if (this.endRequested || !runAgain) break;
      } finally {
        this.lookupInFlight = false;
        this.lookupReassured = false;
      }
    }
    await this.ttsChain;
    if (this.endRequested && !signal.aborted) {
      await this.waitPlayed();
      await this.hangup();
    } else if (!signal.aborted) {
      void this.waitPlayed();
    }
  }

  private async transferAfterSpeech(number: string) {
    // Let the "connecting you now" line be generated and played
    await new Promise((r) => setTimeout(r, 300));
    if (this.responding) await this.responding.catch(() => {});
    await this.waitPlayed();
    const token = crypto.randomBytes(16).toString("hex");
    TRANSFER_TARGETS.set(token, {
      number, callerId: this.info.direction === "INBOUND" ? this.info.to : this.info.from, at: Date.now(),
    });
    try {
      await plivo.transferCall(this.callUuid, `${config.publicUrl}/plivo/transfer-xml?t=${token}`);
      log.info("transferred to staff", { callId: this.session.callId });
      await this.finish("transferred", false);
    } catch (e) {
      log.error("transfer failed", { err: (e as Error).message });
      this.transferring = false;
      this.messages.push({ role: "system", content: "The transfer failed. Apologize and offer to take a message with save_inquiry." });
      this.respond();
    }
  }

  private sendBookingSms(args: Record<string, unknown>, result: Record<string, any>) {
    try {
      const rawCallback = typeof (args.phone ?? args.callbackPhone) === "string"
        ? String(args.phone ?? args.callbackPhone).trim()
        : "";
      const cbDigits = rawCallback.replace(/\D/g, "");
      const isPlaceholderPhone = /^(1234567890|0123456789|(\d)\2{9})$/.test(cbDigits.slice(-10));
      const isMeaningfulPhone = cbDigits.length >= 10 && !isPlaceholderPhone;
      const phoneToUse = isMeaningfulPhone ? rawCallback : this.info.from;
      const targetPhone = plivo.normalizePhone(phoneToUse);

      const clinicRaw = this.info.direction === "OUTBOUND" ? this.info.from : this.info.to;
      const clinicPhone = plivo.normalizePhone(this.session?.clinic?.aiPhoneNumber || clinicRaw);

      if (!targetPhone || !clinicPhone || !plivo.canSendSms()) {
        log.warn("cannot send SMS, missing phone number or Plivo credentials", { targetPhone, clinicPhone, canSend: plivo.canSendSms() });
        return;
      }
      const clinicName = this.session?.clinic?.name || "Demo Family Dental";
      const rawWhen = (result.when as string) || (result.startAt as string) || (args.startAt as string) || "";
      const when = formatHumanWhen(rawWhen);
      const body = `${clinicName}: Your dental appointment is confirmed for ${when}. If you need to make changes or have questions, please call us. Thank you!`;
      plivo.sendSms(clinicPhone, targetPhone, body)
        .then(() => log.info("booking confirmation SMS sent via Plivo", { to: targetPhone, from: clinicPhone, callId: this.session?.callId }))
        .catch((e) => log.error("failed to send booking SMS via Plivo", { err: (e as Error).message, to: targetPhone, callId: this.session?.callId }));
    } catch (e) {
      log.error("error preparing booking SMS", { err: (e as Error).message, callId: this.session?.callId });
    }
  }

  async hangup(): Promise<void> {
    this.endRequested = true;
    try { this.stt.close(); } catch {}
    try { await plivo.hangupCall(this.callUuid); } catch (e) { log.warn("hangup failed", { err: (e as Error).message }); }
    await this.finish("ended by AI");
  }

  // ---------------- end of call ----------------

  private transcript(): string {
    if (this.transcriptEvents.length > 0) {
      return this.transcriptEvents
        .map((e) => {
          if (e.kind === "context") return `Context: ${e.text}`;
          if (e.kind === "tool") return `Tool: ${e.text}`;
          if (e.kind === "caller") return `Caller: ${e.text}`;
          return `AI: ${e.text}`;
        })
        .join("\n");
    }
    const lines: string[] = [];
    for (const m of this.messages) {
      if ((m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim()) {
        lines.push(`${m.role === "user" ? "Caller" : "AI"}: ${m.content.trim()}`);
      }
    }
    return lines.join("\n");
  }

  /** Average reply latency in ms (caller stops talking -> first audio), for tests and logs. */
  get avgLatencyMs(): number | null {
    return this.latencies.length ? Math.round(this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length) : null;
  }

  async finish(reason: string, closeSocket = true): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.cancelPendingCommit();
    if (this.maxTimer) clearTimeout(this.maxTimer);
    if (this.thinkTimer) clearTimeout(this.thinkTimer);
    this.abort?.abort();
    this.stt.close();
    this.tts.close();
    if (closeSocket) try { this.ws.close(); } catch { /* ignore */ }
    if (!this.session && this.sessionPromise) {
      try {
        this.session = await Promise.race([
          this.sessionPromise,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("session timeout")), 4000)),
        ]);
      } catch { /* session never started */ }
    }
    if (!this.session) return;
    if (this.session.isDemoFallback) {
      await this.ensureRealSession();
    }
    const transcript = this.transcript();
    const summary = await summarize(transcript);
    if (!this.session.isDemoFallback) {
      await api.endCall(this.session.callId, transcript, summary, Math.round((Date.now() - this.started) / 1000));
    } else {
      log.error("call ended in demo fallback mode — call record & transcript were NOT saved to Neon", {
        callId: this.session.callId,
        reason,
        apiUrl: config.apiUrl,
      });
    }
    log.info("call ended", { callId: this.session.callId, reason, avgReplyMs: this.avgLatencyMs, persisted: !this.session.isDemoFallback });
  }
}
