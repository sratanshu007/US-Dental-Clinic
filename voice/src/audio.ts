// Lightweight 8 kHz G.711 mu-law DSP helpers for telephony clarity and anti-clipping.
// Runs inline on streaming chunks (~0.05 ms per second of audio) with zero external dependencies.

const ULAW_BIAS = 0x84;
const ULAW_MAX = 0x7fff;

/** Decode a G.711 mu-law byte into signed 16-bit PCM. */
export function ulawToPcm(u: number): number {
  u = ~u & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + ULAW_BIAS) << exponent;
  sample -= ULAW_BIAS;
  return sign ? -sample : sample;
}

export const ULAW_TABLE = Int16Array.from({ length: 256 }, (_, i) => ulawToPcm(i));

/** Encode a signed 16-bit PCM sample into a G.711 mu-law byte (ITU-T G.711). */
export function pcmToUlaw(pcm: number): number {
  let s = pcm | 0;
  if (s < -32768) s = -32768;
  else if (s > 32767) s = 32767;
  const sign = s < 0 ? 0x80 : 0;
  if (s < 0) s = -s;
  if (s > ULAW_MAX) s = ULAW_MAX;
  s += ULAW_BIAS;
  let exp = 7;
  for (let mask = 0x4000; exp > 0 && (s & mask) === 0; exp--, mask >>= 1) { /* find MSB segment */ }
  const mant = (s >> (exp + 3)) & 0x0f;
  return (~(sign | (exp << 4) | mant)) & 0xff;
}

const PCM16_TO_ULAW = Uint8Array.from({ length: 65536 }, (_, idx) => pcmToUlaw((idx << 16) >> 16));

/** Fast O(1) 16-bit signed integer to mu-law lookup. */
export function fastPcmToUlaw(pcm: number): number {
  const clamped = pcm > 32767 ? 32767 : pcm < -32768 ? -32768 : pcm | 0;
  return PCM16_TO_ULAW[clamped & 0xffff];
}

/** Soft-knee peak limiter in [-1, 1] normalized float range: linear up to 0.65, smooth saturation above. */
export function softLimit(x: number): number {
  const ax = Math.abs(x);
  if (ax <= 0.65) return x;
  const over = ax - 0.65;
  const limited = 0.65 + 0.31 * Math.tanh(over / 0.31);
  return x < 0 ? -limited : limited;
}

/** Softly mix caller + AI PCM16 samples for recordings without flat 0 dBFS hard clipping. */
export function softMixPcm16(a: number, b: number): number {
  const sum = a + b;
  if (sum >= -24000 && sum <= 24000) return sum;
  return Math.round(softLimit(sum / 32768) * 32767);
}

interface BiquadCoeffs {
  b0: number; b1: number; b2: number; a1: number; a2: number;
}

/** Peaking EQ filter (Audio EQ Cookbook) for sample rate Fs. */
function peakingEq(fs: number, f0: number, q: number, gainDb: number): BiquadCoeffs {
  const a = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * f0) / fs;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha / a;
  return {
    b0: (1 + alpha * a) / a0,
    b1: (-2 * cosW0) / a0,
    b2: (1 - alpha * a) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha / a) / a0,
  };
}

class Biquad {
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  constructor(private readonly c: BiquadCoeffs) {}

  step(x: number): number {
    const y = this.c.b0 * x + this.c.b1 * this.x1 + this.c.b2 * this.x2 - this.c.a1 * this.y1 - this.c.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }

  reset(): void {
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
  }

  isQuiet(): boolean {
    return Math.abs(this.x1) < 1e-6 && Math.abs(this.y1) < 1e-6 && Math.abs(this.y2) < 1e-6;
  }
}

/**
 * Outbound 8 kHz mu-law telephony conditioner:
 *  - +1.5 dB warmth lift at 190 Hz (restores vocal fullness)
 *  - -2.5 dB boxiness cut at 480 Hz (reduces hollow "phone horn" resonance)
 *  - +2.5 dB clarity lift at 2400 Hz (improves consonant crispness)
 *  - +3.0 dB makeup gain + soft limiter (matches caller loudness cleanly without clipping)
 */
export class MulawConditioner {
  private readonly warmth = new Biquad(peakingEq(8000, 190, 0.9, 1.5));
  private readonly debox = new Biquad(peakingEq(8000, 480, 1.0, -2.5));
  private readonly presence = new Biquad(peakingEq(8000, 2400, 0.85, 2.5));
  private readonly gain = Math.pow(10, 4.0 / 20); // ~1.58x level balance boost with soft-limiter protection

  process(chunk: Buffer): Buffer {
    if (!chunk.length) return chunk;
    // Fast-path digital silence (0xff / 0x7f) when filter state is settled
    let allSilence = true;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0xff && chunk[i] !== 0x7f) { allSilence = false; break; }
    }
    if (allSilence && this.warmth.isQuiet() && this.debox.isQuiet() && this.presence.isQuiet()) {
      return chunk;
    }
    const out = Buffer.allocUnsafe(chunk.length);
    for (let i = 0; i < chunk.length; i++) {
      const s = ULAW_TABLE[chunk[i]] / 32768;
      let y = this.warmth.step(s);
      y = this.debox.step(y);
      y = this.presence.step(y);
      y = softLimit(y * this.gain);
      out[i] = fastPcmToUlaw(Math.round(y * 32767));
    }
    return out;
  }

  reset(): void {
    this.warmth.reset();
    this.debox.reset();
    this.presence.reset();
  }
}
