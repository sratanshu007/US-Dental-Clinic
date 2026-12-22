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
import type { Session, SessionResponse } from "./apiClient";
import { config } from "./config";
import { chatStream, type Message, SentenceSplitter, summarize, type ToolCall } from "./llm";
import { log } from "./log";
import * as plivo from "./plivo";
import { buildPrompt, openingLine } from "./prompts";
import { DeepgramStt } from "./stt";
import { API_TOOLS, toolsFor, type ToolName } from "./tools";
import { MulawConditioner } from "./audio";
import { Recorder } from "./recorder";
import { cachedAudio, cleanSpeechText, FILLERS, speakAhead, STILL_HERE, THINKING, TROUBLE, TtsStream } from "./tts";

export interface CallInfo {
  direction: "INBOUND" | "OUTBOUND";
  from: string;
  to: string;
  taskId?: string;
  /** Started by the answer webhook so it's ready when audio connects */
  session?: Promise<SessionResponse>;
}

/** token -> staff number, read by /plivo/transfer-xml (short-lived) */
export const TRANSFER_TARGETS = new Map<string, { number: string; callerId?: string; at: number }>();

/** True when the AI clearly ended with a farewell and the caller had signaled they were done. */
export function shouldAutoHangup(aiText: string, callerText: string): boolean {
  const cleanedTail = cleanSpeechText(aiText).trim().replace(/[.!?"'\s\u{1F300}-\u{1FAFF}]+$/gu, "");
  const aiSaidBye = /\b(goodbye|bye|have a (great|good|wonderful) (day|evening|weekend)|take care)$/i.test(cleanedTail);
  const userDone = /\b(no(thing else)?|that'?s (it|all)|all set|i'?m good|bye|goodbye|thank(s| you)|don'?t need)\b/i.test(callerText);
  return aiSaidBye && userDone;
}

const MAX_TOOL_ROUNDS = 6;
// Exclude pure hesitation sounds ("uh", "um") when checking for real interim interruptions
const HESITATION = /^(um+|uh+|er+|ah+|hm+|hmm+|mhm)$/i;
export const nonFillerWords = (s: string) => s.trim().split(/\s+/).filter((w) => w && !HESITATION.test(w)).length;

// "Listening noises" — not a real interruption while the AI is talking
const BACKCHANNEL = /^(ok(ay)?|k|yeah|yep|yes|uh[- ]?huh|mm[- ]?hmm|mhm|hmm|right|sure|alright|all right|got it|cool|great|i see|oh|ah|aha)[.!,]?$/i;
// Sounds like they're not done yet ("uh my...", "my name is...", "hold on...")
export const INCOMPLETE = /(\b(and|but|so|or|because|um+|uh+|er+|ah+|like|well|wait|hold on|hang on|let me|my|my name is|first name|last name|date of birth|born|it's|it is|i'm|i am|i want|i'd like|i need|the|a|an|to|for|at|on|with|in|of|is|was)|,)\s*$/i;

export class CallSession {
  private session!: Session;
  private messages: Message[] = [];
  private stt = new DeepgramStt();
  private tts = new TtsStream();
  private sttAttempts = 0;
  private sttTimer: NodeJS.Timeout | null = null;
  private ttsFlushTimer: NodeJS.Timeout | null = null;
  private sttLang?: string;
  private voice = config.tts.voice; // switched to the English/Spanish voice for Spanish-enabled clinics
  private audioCond = new MulawConditioner();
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
  private lastAiEndedWithQuestion = false;
  private activeSpoken: string[] = [];
  // While a lookup (check_availability, book_appointment...) is running, a "hello?" from the caller must not
  // cancel it: we answer "I'm here" and add what they said after the lookup result.
  private toolRunning = false;
  private heldUser: string[] = [];
  private recorder = new Recorder(config.maxCallSeconds + 60);
  // Call quality counters, sent with the call record so bad calls get flagged for review
  private q = { turns: 0, maxReplyMs: 0, slowReplies: 0, toolFailures: 0, responseFailures: 0, slowTools: 0 };
  private thinkTurn = 0;
  private consecutiveLlmFailures = 0;

  constructor(private ws: WebSocket, private streamId: string, private callUuid: string, private info: CallInfo) {
    // Attach all listeners before connect() so an early socket error never crashes the process
    this.attachStt(this.stt);
    this.attachTts(this.tts);
    this.ws.on("message", (raw) => this.onPlivoMessage(raw.toString()));
    this.ws.on("close", () => void this.finish("caller hung up"));
  }

  private get callId(): string | undefined {
    return (this.session as Session | undefined)?.callId;
  }

  private attachStt(stt: DeepgramStt): void {
    stt.on("interim", (text) => {
      this.cancelPendingCommit(); // still talking
      if (this.isAiTalking() && nonFillerWords(text) >= 2 && !BACKCHANNEL.test(text.trim())) this.interrupt();
    });
    stt.on("final", (text, speechFinal) => {
      if (text) {
        this.cancelPendingCommit();
        const t = text.trim();
        // P1-5: don't swallow "yes/yeah/sure" when the AI just asked a question
        if (this.isAiTalking() && !this.userBuf && !this.lastAiEndedWithQuestion && BACKCHANNEL.test(t)) return;
        // A lone "okay" after the caller already cut in just joins their turn; it isn't a second barge-in
        if (this.isAiTalking() && !(this.userBuf && BACKCHANNEL.test(t))) this.interrupt();
        this.userBuf = `${this.userBuf} ${t}`.trim();
      }
      if (speechFinal) this.scheduleCommit();
      else if (text && /[.?!]$/.test(text.trim()) && !INCOMPLETE.test(this.userBuf)) {
        // Fallback commit when a sentence clearly finished but speech_final wasn't emitted yet
        this.scheduleCommit(config.deepgram.endpointingMs + 250);
      }
    });
    stt.on("utteranceEnd", () => this.commitUserTurn());
    stt.on("error", (e) => {
      if (this.finished) return;
      log.warn("stt error", { err: e.message, callId: this.callId });
      this.scheduleSttReconnect();
    });
    stt.on("close", () => {
      if (!this.finished && stt === this.stt) this.scheduleSttReconnect();
    });
  }

  private scheduleSttReconnect(): void {
    if (this.finished || this.sttTimer) return;
    if (this.sttAttempts >= 3) {
      log.error("stt reconnect exhausted", { callId: this.callId });
      this.q.responseFailures++;
      if (this.session?.clinic.transferNumber) {
        const num = String(this.session.clinic.transferNumber);
        this.speakFallback(TROUBLE, () => void this.transferAfterSpeech(num));
      } else if (this.session) {
        this.speakFallback(TROUBLE, () => void this.hangup());
      } else {
        void this.hangup();
      }
      return;
    }
    const delays = [250, 500, 1000];
    const delay = delays[this.sttAttempts] ?? 1000;
    this.sttAttempts++;
    this.sttTimer = setTimeout(() => {
      this.sttTimer = null;
      if (this.finished) return;
      this.swapStt(this.sttLang);
    }, delay);
  }

  private swapStt(lang?: string): void {
    const old = this.stt;
    const next = new DeepgramStt(lang);
    this.attachStt(next);
    this.stt = next;
    old.close();
    next.connect();
  }

  private attachTts(tts: TtsStream): void {
    tts.on("audio", (chunk) => this.playAudio(chunk));
    tts.on("error", (e) => log.warn("tts stream unavailable, using HTTPS", { err: e.message, callId: this.callId }));
  }

  private swapTts(voice: string): void {
    const old = this.tts;
    const next = new TtsStream(voice);
    this.attachTts(next);
    this.tts = next;
    old.close();
    next.connect();
  }

  async start(): Promise<void> {
    if (this.finished) return;
    // Open speech sockets right away, in parallel with fetching the session
    this.stt.connect();
    this.tts.connect();

    let res: SessionResponse;
    try {
      res = await (this.info.session ?? api.startCall(this.info.direction, this.info.from, this.info.to, this.callUuid, this.info.taskId));
    } catch (e) {
      log.error("could not start call session", { err: (e as Error).message });
      await this.transferToFallback("ERROR", null);
      return;
    }
    if (this.finished) return;
    if ("available" in res && res.available === false) {
      await this.transferToFallback(res.reason, res.fallbackTransfer ?? null);
      return;
    }
    this.session = res as Session;
    log.info("call started", { callId: this.session.callId, purpose: this.session.purpose, direction: this.info.direction });
    if (this.session.clinic.spanish) {
      // Spanish clinic (Pro): transcribe English + Spanish, and speak with a voice that handles both.
      this.voice = config.tts.spanishVoice;
      this.swapTts(this.voice);
      if (config.deepgram.language !== "multi") {
        this.sttLang = "multi";
        this.swapStt("multi");
      }
    }
    this.messages.push({ role: "system", content: buildPrompt(this.session) });

    this.maxTimer = setTimeout(() => {
      log.warn("call hit max duration", { callId: this.callId });
      void this.hangup();
    }, config.maxCallSeconds * 1000);

    // Greet immediately from cached audio — no LLM round trip for the first words
    const opening = openingLine(this.session);
    this.messages.push({ role: "assistant", content: opening });
    try {
      this.playAudio(await cachedAudio(opening, this.voice));
      void this.waitPlayed();
    } catch (e) {
      log.warn("greeting audio failed", { err: (e as Error).message, callId: this.callId });
    }
  }

  private async transferToFallback(reason: string, to: string | null): Promise<void> {
    const q = new URLSearchParams({ reason });
    if (to) q.set("to", to);
    try {
      await plivo.transferCall(this.callUuid, `${config.publicUrl}/plivo/fallback-xml?${q.toString()}`);
      await this.finish(`fallback:${reason}`, false);
    } catch (e) {
      log.warn("fallback transfer failed", { err: (e as Error).message });
      await this.finish(`fallback_failed:${reason}`, true);
    }
  }

  private speakFallback(text: string, after: () => void): void {
    void cachedAudio(text, this.voice)
      .then((buf) => { this.playAudio(buf); after(); })
      .catch(() => after());
  }

  // ---------------- Plivo media stream ----------------

  private onPlivoMessage(raw: string) {
    let m: any;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.event === "media" && m.media?.payload) {
      if (m.media.track && m.media.track !== "inbound") return;
      const audio = Buffer.from(m.media.payload, "base64");
      this.stt.send(audio);
      this.recorder.addCaller(audio);
    } else if (m.event === "playedStream") {
      const cp = this.pendingCheckpoint;
      if (cp && m.name === cp.name) cp.resolve();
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
      this.q.turns++;
      this.q.maxReplyMs = Math.max(this.q.maxReplyMs, ms);
      if (ms > config.quality.slowReplyMs) this.q.slowReplies++;
      log.info("reply latency", { ms, callId: this.session?.callId });
    }
    const audio = config.tts.audioConditioning ? this.audioCond.process(chunk) : chunk;
    this.bytesQueued += audio.length;
    this.recorder.addAi(audio);
    this.speaking = true;
    this.sendPlivo({ event: "playAudio", media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload: audio.toString("base64") } });
  }

  private clearAudio() {
    this.sendPlivo({ event: "clearAudio", streamId: this.streamId });
    this.recorder.clear();
    this.audioCond.reset();
    this.speaking = false;
    this.bytesQueued = 0;
    if (this.pendingCheckpoint) { clearTimeout(this.pendingCheckpoint.timer); this.pendingCheckpoint.resolve(); }
  }

  /** Resolves when everything queued so far has been played (or a safe estimate passes). */
  private waitPlayed(): Promise<void> {
    if (!this.speaking) return Promise.resolve();
    const name = `cp${++this.seq}`;
    const estimateMs = Math.ceil((this.bytesQueued / 8000) * 1000) + 1500; // 8 kHz mu-law = 8000 bytes/s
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
  private scheduleCommit(delayMs?: number) {
    this.cancelPendingCommit();
    if (!this.userBuf) return;
    if (INCOMPLETE.test(this.userBuf)) {
      this.commitTimer = setTimeout(() => this.commitUserTurn(), config.deepgram.incompleteWaitMs);
    } else if (delayMs && delayMs > 0) {
      this.commitTimer = setTimeout(() => this.commitUserTurn(), delayMs);
    } else {
      this.commitUserTurn();
    }
  }

  private commitUserTurn() {
    this.cancelPendingCommit();
    const text = this.userBuf.trim();
    if (!text || this.finished || this.transferring || this.endRequested) return;
    this.userBuf = "";
    if (this.toolRunning) {
      this.heldUser.push(text);
      cachedAudio(STILL_HERE, this.voice).then((a) => this.playAudio(a)).catch(() => { });
      return;
    }
    if (this.responding) this.interrupt();
    // C-11: deterministic emergency keyword guard in code
    if (/\b(can'?t breathe|trouble breathing|won'?t stop bleeding|uncontrolled bleeding|swelling.*(eye|throat|neck)|major trauma)\b/i.test(text)) {
      this.messages.push({ role: "user", content: text });
      const msg = "If this is a life-threatening emergency, please hang up and dial 911 right away.";
      this.messages.push({ role: "assistant", content: msg });
      this.endRequested = true;
      log.warn("emergency keyword guard triggered", { callId: this.callId });
      this.speakFallback(msg, () => void this.hangup());
      return;
    }
    this.messages.push({ role: "user", content: text });
    this.turnEndedAt = Date.now();
    this.firstAudioLogged = false;
    this.respond();
  }

  /** Barge-in: stop generating and clear what Plivo hasn't played yet. */
  private interrupt() {
    if (this.endRequested || this.transferring) return; // let the goodbye / transfer line finish
    if (this.ttsFlushTimer) { clearTimeout(this.ttsFlushTimer); this.ttsFlushTimer = null; }
    if (this.toolRunning) { this.tts.clear(); this.clearAudio(); return; } // stop the filler, keep the lookup going
    if (!this.abort && !this.speaking) return;
    // P1-6: push partial assistant text synchronously BEFORE commitUserTurn appends the new user message
    if (this.activeSpoken.length) {
      this.messages.push({ role: "assistant", content: `${this.activeSpoken.join(" ")} …` });
      this.activeSpoken = [];
    }
    this.abort?.abort();
    this.abort = null;
    this.tts.clear();
    this.clearAudio();
    this.ttsChain = Promise.resolve();
  }

  private respond() {
    const ctrl = new AbortController();
    this.abort = ctrl;
    // A slow LLM shouldn't mean silence: after a beat, a short "Mm-hmm." like a person thinking
    if (this.thinkTimer) clearTimeout(this.thinkTimer);
    if (config.deepgram.thinkingAckMs > 0 && this.turnEndedAt) {
      this.thinkTimer = setTimeout(() => {
        if (this.firstAudioLogged || ctrl.signal.aborted || this.finished) return;
        const text = THINKING[this.thinkTurn++ % THINKING.length];
        cachedAudio(text, this.voice).then((a) => { if (!this.firstAudioLogged && !ctrl.signal.aborted) this.playAudio(a); }).catch(() => { });
      }, config.deepgram.thinkingAckMs);
    }
    const run = this.generate(ctrl.signal)
      .then(() => { this.consecutiveLlmFailures = 0; })
      .catch((e) => {
        if (ctrl.signal.aborted || this.finished) return;
        log.error("response failed", { err: (e as Error).message, callId: this.session.callId });
        // Roll back any trailing assistant tool_calls without matching tool replies so future turns don't 400
        while (this.messages.length) {
          const last = this.messages[this.messages.length - 1];
          if (last.role === "assistant" && last.tool_calls?.length) this.messages.pop();
          else break;
        }
        this.q.responseFailures++;
        this.consecutiveLlmFailures++;
        if (this.consecutiveLlmFailures >= 2 && this.session.clinic.transferNumber) {
          const msg = "I'm sorry, I'm having trouble right now. Let me connect you with our front desk team.";
          this.messages.push({ role: "assistant", content: msg });
          this.speakFallback(msg, () => void this.transferAfterSpeech(String(this.session.clinic.transferNumber)));
          return;
        }
        // Never leave the caller in silence: say a short line and let them repeat.
        this.messages.push({ role: "assistant", content: TROUBLE });
        cachedAudio(TROUBLE, this.voice).then((a) => this.playAudio(a)).catch(() => { });
      })
      .finally(() => {
        if (this.responding === run) this.responding = null;
        if (this.abort === ctrl) this.abort = null;
      });
    this.responding = run;
  }

  private flushTts() {
    if (this.ttsFlushTimer) { clearTimeout(this.ttsFlushTimer); this.ttsFlushTimer = null; }
    if (this.tts.unavailable) return;
    const p = this.tts.flush();
    this.ttsChain = this.ttsChain.then(() => p).catch((e) => log.warn("tts flush error", { err: (e as Error).message }));
  }

  /** Speak one sentence: streaming socket when available, HTTPS speak-ahead otherwise. Sentences play in order. */
  private queueSpeech(sentence: string, signal: AbortSignal, spoken: string[], deferFlush = false) {
    const clean = cleanSpeechText(sentence).trim();
    if (!clean) return;
    spoken.push(clean);
    if (!this.tts.unavailable) {
      // Streaming Deepgram socket: batch fast back-to-back sentences into one breath when streaming
      if (deferFlush) {
        this.tts.speakChunk(clean);
        if (this.ttsFlushTimer) clearTimeout(this.ttsFlushTimer);
        this.ttsFlushTimer = setTimeout(() => this.flushTts(), 180);
        this.ttsFlushTimer.unref();
      } else {
        if (this.ttsFlushTimer) { clearTimeout(this.ttsFlushTimer); this.ttsFlushTimer = null; }
        const p = this.tts.say(clean);
        this.ttsChain = this.ttsChain.then(() => p).catch((e) => log.warn("tts say error", { err: (e as Error).message }));
      }
      return;
    }
    // HTTPS voices (Rime, Azure, or Deepgram when its socket is down): start synthesis now so it overlaps the
    // previous sentence's playback, then play in order.
    const ahead = speakAhead(clean, signal, this.voice);
    this.ttsChain = this.ttsChain.then(async () => {
      if (signal.aborted) return;
      try {
        for await (const chunk of ahead) {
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
      const audio = await cachedAudio(text, this.voice);
      await this.ttsChain; // after anything already queued
      if (signal.aborted) return;
      this.playAudio(audio);
      // Do NOT push filler into this.messages here: tool_calls must be followed immediately by role:"tool" messages.
    } catch { /* not worth failing the turn */ }
  }

  private async generate(signal: AbortSignal): Promise<void> {
    const tools = toolsFor(this.session.purpose, !!this.session.clinic.transferNumber);
    let retriedLength = false;
    let nextMaxTokens: number | undefined;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const splitter = new SentenceSplitter();
      const spoken: string[] = [];
      this.activeSpoken = spoken;
      let calls: ToolCall[] = [];
      let fullText = "";
      let finishReason: string | undefined;
      try {
        for await (const ev of chatStream(this.messages, tools, signal, nextMaxTokens)) {
          if (ev.type === "text") for (const s of splitter.push(ev.delta)) this.queueSpeech(s, signal, spoken, true);
          else { calls = ev.toolCalls; fullText = ev.text; finishReason = ev.finishReason; }
        }
      } catch (e) {
        this.activeSpoken = [];
        if (this.ttsFlushTimer) { clearTimeout(this.ttsFlushTimer); this.ttsFlushTimer = null; }
        if (signal.aborted) {
          return;
        }
        throw e;
      }
      this.activeSpoken = [];
      nextMaxTokens = undefined;
      if (finishReason === "length" && calls.length && !retriedLength) {
        retriedLength = true;
        nextMaxTokens = config.llm.maxTokensTool;
        continue;
      }
      const tail = finishReason === "length" && !calls.length ? null : splitter.flush();
      if (tail) this.queueSpeech(tail, signal, spoken, false);
      else this.flushTts();
      if (signal.aborted) return;

      this.messages.push({ role: "assistant", content: fullText || null, ...(calls.length ? { tool_calls: calls } : {}) });
      if (!calls.length) {
        // If the LLM said "let me check / one sec" without calling a tool, nudge via system role (excluded from transcript) so it calls the tool now
        const stalledChecking = round === 0 &&
          /\b(let me check|one sec|just a moment|still checking|checking (our|for|the) (availability|available|schedule|slots|openings))\b/i.test(fullText) &&
          !/\b\d{1,2}(:\d{2})?\s?(am|pm)\b/i.test(fullText);
        if (stalledChecking && this.session.purpose !== "FEEDBACK") {
          this.messages.push({ role: "system", content: "You must call check_availability right now instead of saying you are checking. Call it immediately." });
          continue;
        }
        this.lastAiEndedWithQuestion = fullText.trim().endsWith("?");
        const lastUser = [...this.messages].reverse().find((m) => m.role === "user");
        const userText = typeof lastUser?.content === "string" ? lastUser.content : "";
        if (shouldAutoHangup(fullText, userText)) this.endRequested = true;
        break;
      }
      this.lastAiEndedWithQuestion = false;

      // Dead air while we look something up feels robotic: say a quick bridge if the AI didn't already.
      const lookup = calls.find((c) => API_TOOLS.has(c.function.name as ToolName) && c.function.name !== "opt_out_calls");
      const fillerDone = lookup && !spoken.length ? this.filler(lookup.function.name, signal) : Promise.resolve();

      let runAgain = false;
      this.toolRunning = true;
      // Execute tool calls sequentially in order so dependent tools (e.g. verify_caller -> find_my_appointments) never race
      const results: Array<{ role: "tool"; tool_call_id: string; content: string }> = [];
      for (const c of calls) {
        const name = c.function.name as ToolName;
        let args: Record<string, unknown> | null = {};
        if (c.function.arguments) {
          try { args = JSON.parse(c.function.arguments); } catch { args = null; }
        }
        let result: Record<string, unknown>;
        if (args === null || typeof args !== "object" || Array.isArray(args)) {
          this.q.toolFailures++;
          result = { ok: false, error: "Arguments were incomplete or invalid JSON, call again." };
          runAgain = true;
        } else if (API_TOOLS.has(name)) {
          const t0 = Date.now();
          result = await api.tool(name, this.session.callId, args);
          const ms = Date.now() - t0;
          if (result.timeout) this.q.toolFailures++;
          if (ms > config.quality.deadAirMs) this.q.slowTools++;
          log.info("tool", { name, ok: result.ok !== false, ms, callId: this.session.callId });
          runAgain = true;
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
        results.push({ role: "tool" as const, tool_call_id: c.id, content: JSON.stringify(result) });
      }
      this.toolRunning = false;
      // Always record the results right after the tool call, or the next LLM request is invalid
      // (an assistant tool_call with no tool reply) and the AI loses track of the booking.
      this.messages.push(...results);
      if (this.heldUser.length) {
        this.messages.push({ role: "user", content: this.heldUser.join(" ") });
        this.heldUser = [];
        runAgain = true;
      }
      await fillerDone;
      if (signal.aborted) return;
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
    if (this.responding) await this.responding.catch(() => { });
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

  async hangup(): Promise<void> {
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
    if (this.ttsFlushTimer) { clearTimeout(this.ttsFlushTimer); this.ttsFlushTimer = null; }
    if (this.sttTimer) { clearTimeout(this.sttTimer); this.sttTimer = null; }
    if (this.maxTimer) clearTimeout(this.maxTimer);
    if (this.thinkTimer) clearTimeout(this.thinkTimer);
    this.abort?.abort();
    this.stt.close();
    this.tts.close();
    if (closeSocket) try { this.ws.close(); } catch { /* ignore */ }
    if (!(this.session as Session | undefined)) {
      log.info("call ended before session", { reason, callUuid: this.callUuid });
      return;
    }
    const transcript = this.transcript();
    const durationSec = Math.round((Date.now() - this.started) / 1000);
    // Persist transcript and duration immediately before summarizing (safe across SIGTERM)
    await api.endCall(this.session.callId, transcript, null, durationSec, this.q);
    // Recording: only if the clinic keeps recordings, and only real calls (a second or more of audio)
    if (this.session.clinic.recordCalls !== false && this.recorder.seconds >= 1) {
      await api.uploadRecording(this.session.callId, this.recorder.toWav());
    }
    const summary = await Promise.race([
      summarize(transcript),
      new Promise<null>((r) => setTimeout(() => r(null), 8_000)),
    ]);
    await api.saveSummary(this.session.callId, summary);
    log.info("call ended", { callId: this.session.callId, reason, avgReplyMs: this.avgLatencyMs });
  }
}
