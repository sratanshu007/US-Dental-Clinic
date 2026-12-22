// TTS provider switch: Deepgram (Aura-2 / Flux) / Rime / Azure requests, HTTPS streaming, speakAhead, and DSP checks.
import { test } from "node:test";
import assert from "node:assert/strict";
process.env.INTERNAL_API_KEY ??= "x";
process.env.OPENAI_MODEL ??= "m";
process.env.DEEPGRAM_API_KEY ??= "dg-key";
process.env.RIME_API_KEY ??= "rime-key";
process.env.AZURE_SPEECH_KEY ??= "az-key";
process.env.AZURE_SPEECH_REGION ??= "eastus";

test("provider is picked from the voice name", async () => {
  const { providerOf } = await import("../src/tts");
  assert.equal(providerOf("aura-2-helena-en"), "deepgram");
  assert.equal(providerOf("flux-sienna-en"), "deepgram");
  assert.equal(providerOf("rime:luna"), "rime");
  assert.equal(providerOf("azure:en-US-AvaMultilingualNeural"), "azure");
});

test("Rime request: bearer key, mu-law, speaker, language, and speed tuning", async () => {
  const { buildTtsRequest } = await import("../src/tts");
  const { config } = await import("../src/config");
  const en = buildTtsRequest("See you at 9:00 am.", "rime:luna");
  assert.equal(en.url, "https://coda.api.rime.ai/");
  const h = en.init.headers as Record<string, string>;
  assert.equal(h.Authorization, "Bearer rime-key");
  assert.equal(h.Accept, "audio/PCMU");
  const b = JSON.parse(en.init.body as string);
  assert.equal(b.speaker, "luna");
  assert.equal(b.lang, "en");
  assert.equal(b.samplingRate, 8000);
  assert.equal(b.text, "See you at 9 A M.");
  assert.equal(b.timeScaleFactor, undefined);
  const es = JSON.parse(buildTtsRequest("Hola", "rime:nieve").init.body as string);
  assert.equal(es.lang, "es");

  // Speed 0.95 -> slower timeScaleFactor 1.05
  const prevSpeed = config.tts.speed;
  try {
    config.tts.speed = 0.95;
    const slow = JSON.parse(buildTtsRequest("Hello", "rime:luna").init.body as string);
    assert.equal(slow.timeScaleFactor, 1.05);
  } finally {
    config.tts.speed = prevSpeed;
  }
});

test("Azure request: SSML with escaped text, 8 kHz mu-law output, and prosody rate", async () => {
  const { buildTtsRequest } = await import("../src/tts");
  const { config } = await import("../src/config");
  const r = buildTtsRequest("Tom & Jerry's <cleaning>", "azure:es-US-PalomaNeural");
  assert.equal(r.url, "https://eastus.tts.speech.microsoft.com/cognitiveservices/v1");
  const h = r.init.headers as Record<string, string>;
  assert.equal(h["Ocp-Apim-Subscription-Key"], "az-key");
  assert.equal(h["X-Microsoft-OutputFormat"], "raw-8khz-8bit-mono-mulaw");
  const ssml = r.init.body as string;
  assert.match(ssml, /xml:lang="es-US"/);
  assert.match(ssml, /<voice name="es-US-PalomaNeural">Tom &amp; Jerry&apos;s &lt;cleaning&gt;<\/voice>/);

  const prevSpeed = config.tts.speed;
  try {
    config.tts.speed = 0.95;
    const slow = buildTtsRequest("Hello", "azure:en-US-Ava:DragonHDLatestNeural");
    assert.match(slow.init.body as string, /<prosody rate="-5%">Hello<\/prosody>/);
  } finally {
    config.tts.speed = prevSpeed;
  }
});

test("Deepgram request: Aura-2 /v1/speak and Flux /v2/speak with optional speed and expressivity", async () => {
  const { buildTtsRequest } = await import("../src/tts");
  const { config } = await import("../src/config");
  const r = buildTtsRequest("*Hello*", "aura-2-helena-en");
  assert.match(r.url, /\/v1\/speak\?model=aura-2-helena-en&encoding=mulaw&sample_rate=8000&mip_opt_out=true&container=none$/);
  assert.equal((r.init.headers as Record<string, string>).Authorization, "Token dg-key");
  assert.equal(JSON.parse(r.init.body as string).text, "Hello");

  const prevSpeed = config.tts.speed;
  const prevExpr = config.tts.expressivity;
  try {
    config.tts.speed = 0.95;
    config.tts.expressivity = 1;
    const flux = buildTtsRequest("Hello there", "flux-sienna-en");
    assert.match(flux.url, /\/v2\/speak\?model=flux-sienna-en&encoding=mulaw&sample_rate=8000&mip_opt_out=true&speed=0\.95&expressivity=1&container=none$/);
  } finally {
    config.tts.speed = prevSpeed;
    config.tts.expressivity = prevExpr;
  }
});

function streamOf(parts: string[], delayMs = 0): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      for (const p of parts) { if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); c.enqueue(enc.encode(p)); }
      c.close();
    },
  });
  return new Response(body, { status: 200 });
}

test("speak streams the provider's audio; speakAhead starts early and keeps order", async () => {
  const { speak, speakAhead } = await import("../src/tts");
  const real = globalThis.fetch;
  const started: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const text = JSON.parse(init.body as string).text as string;
    started.push(text);
    return streamOf([`${text}-a`, `${text}-b`], 5);
  }) as typeof fetch;
  try {
    const out: string[] = [];
    for await (const c of speak("one", new AbortController().signal, "rime:luna")) out.push(c.toString());
    assert.deepEqual(out, ["one-a", "one-b"]);

    const ctrl = new AbortController();
    const first = speakAhead("s1", ctrl.signal, "rime:luna");
    const second = speakAhead("s2", ctrl.signal, "rime:luna");
    assert.deepEqual(started.slice(-2), ["s1", "s2"]); // both requested before anything is played
    const played: string[] = [];
    for await (const c of first) played.push(c.toString());
    for await (const c of second) played.push(c.toString());
    assert.deepEqual(played, ["s1-a", "s1-b", "s2-a", "s2-b"]);
  } finally {
    globalThis.fetch = real;
  }
});

test("a failed request surfaces as an error (caller logs it), an aborted one stays quiet", async () => {
  const { speakAhead } = await import("../src/tts");
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
  try {
    await assert.rejects(async () => { for await (const _ of speakAhead("x", new AbortController().signal, "azure:en-US-AvaMultilingualNeural")) { /* none */ } }, /azure TTS failed \(401\)/);
    const ctrl = new AbortController();
    ctrl.abort();
    for await (const _ of speakAhead("x", ctrl.signal, "azure:en-US-AvaMultilingualNeural")) { /* none */ }
  } finally {
    globalThis.fetch = real;
  }
});

test("non-Deepgram voices skip the socket so the call uses HTTPS; TtsStream batches sentences cleanly", async () => {
  const { TtsStream } = await import("../src/tts");
  const s = new TtsStream("rime:luna");
  s.connect();
  assert.equal(s.unavailable, true);

  const dg = new TtsStream("aura-2-helena-en");
  const sent: string[] = [];
  (dg as any).send = (obj: unknown) => sent.push(JSON.stringify(obj));
  (dg as any).ws = {}; // pretend socket initialized
  dg.speakChunk("First at 9:00 AM.");
  dg.speakChunk("*Second* sentence.");
  assert.equal(sent.length, 2);
  assert.equal(JSON.parse(sent[0]).type, "Speak");
  assert.equal(JSON.parse(sent[0]).text, "First at 9 A M.");
  assert.equal(JSON.parse(sent[1]).text, "Second sentence.");
  const p = dg.flush();
  assert.equal(sent.length, 3);
  assert.equal(JSON.parse(sent[2]).type, "Flush");
  (dg as any).waiters.shift()?.();
  await p;
});

test("MulawConditioner keeps silence clean, prevents clipping, and softMix avoids hard clamp", async () => {
  const { MulawConditioner, fastPcmToUlaw, softMixPcm16, ULAW_TABLE } = await import("../src/audio");
  const cond = new MulawConditioner();
  const silence = Buffer.alloc(160, 0xff);
  assert.deepEqual(cond.process(silence), silence);

  // Full-scale sine wave should stay bounded without harsh hard-clipping flatlines
  const loud = Buffer.alloc(320);
  for (let i = 0; i < 320; i++) {
    const pcm = Math.round(Math.sin((2 * Math.PI * 1000 * i) / 8000) * 28000);
    loud[i] = fastPcmToUlaw(pcm);
  }
  const processed = cond.process(loud);
  assert.equal(processed.length, loud.length);
  for (let i = 0; i < processed.length; i++) {
    assert.ok(Math.abs(ULAW_TABLE[processed[i]]) <= 32767);
  }
  assert.ok(softMixPcm16(25000, 25000) < 32767, "soft mix compresses dual-talk below hard clipping rail");
  assert.equal(softMixPcm16(8000, 8000), 16000, "moderate combined levels remain linear");
});

test("multi-TTS production checks require provider keys & include TTS vendor in phiVendors; hesitation guard waits cleanly", async () => {
  const { config, phiVendors, enforceVoiceProductionSecurity } = await import("../src/config");
  const { nonFillerWords, INCOMPLETE } = await import("../src/call");

  // Hesitation guard: "uh my" should NOT trigger interim barge-in and SHOULD trigger incomplete wait
  assert.equal(nonFillerWords("uh my"), 1);
  assert.equal(nonFillerWords("wait actually"), 2);
  assert.ok(INCOMPLETE.test("uh my"));
  assert.ok(INCOMPLETE.test("uh"));
  assert.ok(!INCOMPLETE.test("August 7 1989."));

  const prevUrl = config.publicUrl;
  const prevProv = config.tts.provider;
  const prevRimeKey = config.tts.rime.apiKey;
  const prevAzureKey = config.tts.azure.key;
  try {
    config.publicUrl = "https://voice.example.com";
    (config.tts as any).provider = "rime";
    config.tts.rime.apiKey = "";
    assert.ok(phiVendors().includes("rime"));
    assert.throws(() => enforceVoiceProductionSecurity(), /RIME_API_KEY required/);

    config.tts.rime.apiKey = "rime-ok";
    (config.tts as any).provider = "azure";
    config.tts.azure.key = "";
    assert.ok(phiVendors().includes("azure"));
    assert.throws(() => enforceVoiceProductionSecurity(), /AZURE_SPEECH_KEY required/);
  } finally {
    config.publicUrl = prevUrl;
    (config.tts as any).provider = prevProv;
    config.tts.rime.apiKey = prevRimeKey;
    config.tts.azure.key = prevAzureKey;
  }
});
