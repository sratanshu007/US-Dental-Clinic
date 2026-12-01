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
import { cachedAudio, FILLERS, speak, THINKING, TtsStream } from "./tts";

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
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

// "Listening noises" — not a real interruption while the AI is talking
const BACKCHANNEL = /^(ok(ay)?|k|yeah|yep|yes|uh[- ]?huh|mm[- ]?hmm|mhm|hmm|right|sure|alright|all right|got it|cool|great|i see|oh|ah|aha)[.!,]?$/i;
// Sounds like they're not done yet
const INCOMPLETE = /(\b(and|but|so|or|because|um+|uh+|er+|like|my name is|it's|it is|i'm|i am|i want|i'd like|i need|the|a|to|for|at|on|with|is)|,)\s*$/i;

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

  constructor(private ws: WebSocket, private streamId: string, private callUuid: string, private info: CallInfo) {}

  private async ensureRealSession(): Promise<void> {
    if (!this.session?.isDemoFallback) return;
    try {
      const recovered = await api.startCall(this.info.direction, this.info.from, this.info.to, this.callUuid, this.info.taskId);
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
    this.messages.push({ role: "system", content: buildPrompt(this.session) });

    this.stt.on("interim", (text) => {
      if (this.endRequested || this.finished) return; // call is ending, ignore input
      this.cancelPendingCommit(); // still talking
      if (this.isAiTalking() && !this.isGreetingPlaying && words(text) >= 2 && !BACKCHANNEL.test(text.trim())) this.interrupt();
    });
    this.stt.on("final", (text, speechFinal) => {
      // Once end_call is requested, ignore ALL further caller input — call is ending
      if (this.endRequested || this.finished) return;
      if (text) {
        this.cancelPendingCommit();
        const t = text.trim();
        if (this.isAiTalking() && !this.userBuf && BACKCHANNEL.test(t)) return; // "okay" while AI talks: just listening
        if (this.isGreetingPlaying) {
          // While opening greeting is playing, ignore minor line noise/echo.
          // Only if caller clearly interrupts with 3+ words do we cut greeting and listen.
          if (words(t) >= 3) {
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
      if (speechFinal && !this.isGreetingPlaying) this.scheduleCommit();
    });
    this.stt.on("utteranceEnd", () => {
      if (!this.isGreetingPlaying && !this.endRequested) this.commitUserTurn();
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
    try {
      this.isGreetingPlaying = true;
      this.playAudio(await cachedAudio(opening));
      this.waitPlayed().finally(() => {
        this.isGreetingPlaying = false;
        this.userBuf = ""; // Clear any background noise or acoustic echo that occurred during greeting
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

  private playAudio(chunk: Buffer) {
    if (!chunk.length) return;
    if (!this.firstAudioLogged && this.turnEndedAt) {
      this.firstAudioLogged = true;
      const ms = Date.now() - this.turnEndedAt;
      this.latencies.push(ms);
      log.info("reply latency", { ms, callId: this.session?.callId });
    }
    this.bytesQueued += chunk.length;
    this.speaking = true;
    this.sendPlivo({ event: "playAudio", media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload: chunk.toString("base64") } });
  }

  private clearAudio() {
    this.sendPlivo({ event: "clearAudio", streamId: this.streamId });
    this.speaking = false;
    this.bytesQueued = 0;
    if (this.pendingCheckpoint) { clearTimeout(this.pendingCheckpoint.timer); this.pendingCheckpoint.resolve(); }
  }

  /** Resolves when everything queued so far has been played (or a safe estimate passes). */
  private waitPlayed(): Promise<void> {
    if (!this.speaking) return Promise.resolve();
    const name = `cp${++this.seq}`;
    const estimateMs = Math.ceil((this.bytesQueued / 8000) * 1000) + 400; // 8 kHz mu-law = 8000 bytes/s + 400ms network buffer
    return new Promise<void>((resolve) => {
      const done = () => {
        if (this.pendingCheckpoint?.name === name) this.pendingCheckpoint = null;
        clearTimeout(timer);
        this.speaking = false;
        this.bytesQueued = 0;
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
    if (INCOMPLETE.test(this.userBuf)) {
      this.commitTimer = setTimeout(() => this.commitUserTurn(), config.deepgram.incompleteWaitMs);
    } else {
      this.commitUserTurn();
    }
  }

  private commitUserTurn() {
    this.cancelPendingCommit();
    const text = this.userBuf.trim();
    if (!text || this.finished || this.transferring || this.endRequested || this.isGreetingPlaying) return;
    this.userBuf = "";
    if (/^[.,?!;:\s]+$/.test(text)) return;
    log.info("caller turn", { text, callId: this.session?.callId });
    if (this.responding) this.interrupt();
    this.messages.push({ role: "user", content: text });
    this.turnEndedAt = Date.now();
    this.firstAudioLogged = false;
    this.respond();
  }

  /** Barge-in: stop generating and clear what Plivo hasn't played yet. */
  private interrupt() {
    if (this.endRequested || this.transferring) return; // let the goodbye / transfer line finish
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
    // A slow LLM shouldn't mean silence: after a beat, a short "Mm-hmm." like a person thinking
    if (this.thinkTimer) clearTimeout(this.thinkTimer);
    if (config.deepgram.thinkingAckMs > 0 && this.turnEndedAt) {
      this.thinkTimer = setTimeout(() => {
        if (this.firstAudioLogged || ctrl.signal.aborted || this.finished) return;
        const text = THINKING[this.thinkTurn++ % THINKING.length];
        cachedAudio(text).then((a) => { if (!this.firstAudioLogged && !ctrl.signal.aborted) this.playAudio(a); }).catch(() => {});
      }, config.deepgram.thinkingAckMs);
    }
    const run = this.generate(ctrl.signal)
      .catch((e) => {
        if (!ctrl.signal.aborted) {
          log.error("response failed", { err: (e as Error).message, callId: this.session?.callId });
          try {
            this.queueSpeech("Yes, I'm here. How can I help you with your dental appointment or questions today?", ctrl.signal, []);
          } catch { /* best effort */ }
        }
      })
      .finally(() => {
        if (this.responding === run) this.responding = null;
        if (this.abort === ctrl) this.abort = null;
      });
    this.responding = run;
  }

  /** Speak one sentence: streaming socket when available, HTTPS otherwise. Sentences play in order. */
  private queueSpeech(sentence: string, signal: AbortSignal, spoken: string[]) {
    spoken.push(sentence);
    if (!this.tts.unavailable) {
      // The socket keeps order itself; send right away so synthesis overlaps generation
      const p = this.tts.say(sentence);
      this.ttsChain = this.ttsChain.then(() => p);
      return;
    }
    this.ttsChain = this.ttsChain.then(async () => {
      if (signal.aborted) return;
      try {
        for await (const chunk of speak(sentence, signal)) {
          if (signal.aborted) return;
          this.playAudio(chunk);
        }
      } catch (e) {
        if (!signal.aborted) log.warn("tts failed", { err: (e as Error).message });
      }
    });
  }

  /** A short bridge phrase before a lookup, from cached audio (instant). */
  private async filler(tool: string, signal: AbortSignal) {
    const list = FILLERS[tool] ?? FILLERS.default;
    const text = list[this.fillerTurn++ % list.length];
    try {
      const audio = await cachedAudio(text);
      await this.ttsChain; // after anything already queued
      if (signal.aborted) return;
      this.playAudio(audio);
      this.messages.push({ role: "assistant", content: text });
    } catch { /* not worth failing the turn */ }
  }

  private async generate(signal: AbortSignal): Promise<void> {
    const tools = toolsFor(this.session.purpose, !!this.session.clinic.transferNumber);
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const splitter = new SentenceSplitter();
      const spoken: string[] = [];
      let calls: ToolCall[] = [];
      let fullText = "";
      try {
        for await (const ev of chatStream(this.messages, tools, signal)) {
          if (ev.type === "text") for (const s of splitter.push(ev.delta)) this.queueSpeech(s, signal, spoken);
          else { calls = ev.toolCalls; fullText = ev.text; }
        }
      } catch (e) {
        if (signal.aborted) {
          // Keep roughly what the caller heard so the AI knows it was cut off
          if (spoken.length) this.messages.push({ role: "assistant", content: `${spoken.join(" ")} …` });
          return;
        }
        throw e;
      }
      const tail = splitter.flush();
      if (tail) this.queueSpeech(tail, signal, spoken);
      if (signal.aborted) return;

      const replyText = fullText || spoken.join(" ");
      if (replyText) log.info("assistant reply", { reply: replyText, callId: this.session?.callId });
      this.messages.push({ role: "assistant", content: fullText || null, ...(calls.length ? { tool_calls: calls } : {}) });

      // If booking was completed during this call or the reply contains a goodbye/closing, end the call automatically
      const isGoodbye = /(thank you for calling|thanks for calling|take care.*bye|have a (great|wonderful|good|nice) day|goodbye|bye[!.]?$)/i.test(replyText);
      if (this.bookingCompleted || isGoodbye) {
        log.info("auto-ending call after booking or goodbye", { bookingCompleted: this.bookingCompleted, isGoodbye, callId: this.session?.callId });
        this.endRequested = true;
      }

      if (!calls.length) break;

      // Dead air while we look something up feels robotic: say a quick bridge if the AI didn't already.
      const lookup = calls.find((c) => API_TOOLS.has(c.function.name as ToolName) && c.function.name !== "opt_out_calls");
      const fillerDone = lookup && !spoken.length ? this.filler(lookup.function.name, signal) : Promise.resolve();

      let runAgain = false;
      const results = await Promise.all(calls.map(async (c) => {
        const name = c.function.name as ToolName;
        let args: Record<string, unknown> = {};
        try { args = c.function.arguments ? JSON.parse(c.function.arguments) : {}; } catch { /* bad JSON from model */ }
        let result: Record<string, unknown>;
        if (API_TOOLS.has(name)) {
          if (name === "book_appointment" && this.session.isDemoFallback) {
            await this.ensureRealSession();
          }
          result = await api.tool(name, this.session.callId, args);
          log.info("tool", { name, ok: result.ok !== false, persisted: !result._fallback, callId: this.session.callId });
          runAgain = true;
          if (name === "book_appointment" && result.ok !== false) {
            this.bookingCompleted = true;
            if (result.smsSent !== true) {
              this.sendBookingSms(args, result);
            }
          }
        } else if (name === "end_call") {
          this.endRequested = true;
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
        return { role: "tool" as const, tool_call_id: c.id, content: JSON.stringify(result) };
      }));
      await fillerDone;
      if (signal.aborted) return;
      this.messages.push(...results);
      if (this.endRequested) break;
      if (!runAgain) break;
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
      const rawCallback = typeof args.callbackPhone === "string" ? args.callbackPhone.trim() : "";
      const isMeaningfulPhone = rawCallback.replace(/\D/g, "").length >= 10;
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
