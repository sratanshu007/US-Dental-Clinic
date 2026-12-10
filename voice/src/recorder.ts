// Call recorder: keeps both sides of the call in memory and, at the end, mixes them into one
// 8 kHz 16-bit mono WAV that plays in any browser. Nothing is written to disk here; the API
// encrypts the file before storing it.
//
// Caller audio arrives in real time (20 ms frames). AI audio is sent to Plivo faster than real
// time and played in order, so each AI chunk is placed where it will actually be heard: right
// after the previous one, or "now" if the line was quiet. On barge-in the unplayed tail is dropped.

const RATE = 8000; // samples per second, mu-law = 1 byte per sample

/** G.711 mu-law byte -> 16-bit linear sample. */
function ulawToPcm(u: number): number {
  u = ~u & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign ? -sample : sample;
}
const ULAW_TABLE = Int16Array.from({ length: 256 }, (_, i) => ulawToPcm(i));

export class Recorder {
  private readonly startedAt = Date.now();
  private caller: Buffer[] = [];
  private callerLen = 0;
  private ai: Buffer = Buffer.alloc(RATE * 60, 0xff); // grows as needed; 0xff = mu-law silence
  private aiLen = 0;
  private aiCursor = 0;
  private readonly maxBytes: number;

  constructor(maxSeconds: number) {
    this.maxBytes = maxSeconds * RATE;
  }

  private nowBytes(): number {
    return Math.min(this.maxBytes, Math.round(((Date.now() - this.startedAt) / 1000) * RATE));
  }

  private callerCursor = 0;

  addCaller(chunk: Buffer) {
    const pos = Math.max(this.nowBytes(), this.callerCursor);
    const end = Math.min(this.maxBytes, pos + chunk.length);
    if (end <= pos) return;
    if (pos > this.callerLen) {
      this.caller.push(Buffer.alloc(pos - this.callerLen, 0xff));
      this.callerLen = pos;
    }
    const slice = chunk.subarray(0, end - pos);
    this.caller.push(slice);
    this.callerLen += slice.length;
    this.callerCursor = this.callerLen;
  }

  addAi(chunk: Buffer) {
    const pos = Math.max(this.nowBytes(), this.aiCursor);
    const end = Math.min(this.maxBytes, pos + chunk.length);
    if (end <= pos) return;
    if (end > this.ai.length) {
      const bigger = Buffer.alloc(Math.min(this.maxBytes, Math.max(end, this.ai.length * 2)), 0xff);
      this.ai.copy(bigger, 0, 0, this.aiLen);
      this.ai = bigger;
    }
    chunk.copy(this.ai, pos, 0, end - pos);
    this.aiCursor = end;
    this.aiLen = Math.max(this.aiLen, end);
  }

  /** Barge-in: whatever was queued but not yet played is not part of the call. */
  clear() {
    const now = this.nowBytes();
    if (this.aiLen > now) {
      this.ai.fill(0xff, now, this.aiLen);
      this.aiLen = now;
    }
    this.aiCursor = Math.min(this.aiCursor, now);
  }

  get seconds(): number {
    return Math.max(this.callerLen, this.aiLen) / RATE;
  }

  /** Both sides mixed into one 16-bit PCM mono WAV. */
  toWav(): Buffer {
    const n = Math.max(this.callerLen, this.aiLen);
    const callerAll = Buffer.concat(this.caller, this.callerLen);
    const out = Buffer.alloc(44 + n * 2);
    out.write("RIFF", 0);
    out.writeUInt32LE(36 + n * 2, 4);
    out.write("WAVE", 8);
    out.write("fmt ", 12);
    out.writeUInt32LE(16, 16); // PCM fmt chunk size
    out.writeUInt16LE(1, 20); // PCM
    out.writeUInt16LE(1, 22); // mono
    out.writeUInt32LE(RATE, 24);
    out.writeUInt32LE(RATE * 2, 28); // byte rate
    out.writeUInt16LE(2, 32); // block align
    out.writeUInt16LE(16, 34); // bits per sample
    out.write("data", 36);
    out.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) {
      const a = i < this.callerLen ? ULAW_TABLE[callerAll[i]] : 0;
      const b = i < this.aiLen ? ULAW_TABLE[this.ai[i]] : 0;
      out.writeInt16LE(Math.max(-32768, Math.min(32767, a + b)), 44 + i * 2);
    }
    return out;
  }
}
