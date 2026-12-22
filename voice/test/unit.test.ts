import { test } from "node:test";
import assert from "node:assert/strict";
process.env.INTERNAL_API_KEY ??= "x";
process.env.OPENAI_MODEL ??= "m";

test("sentence splitter speaks complete sentences only", async () => {
  const { SentenceSplitter } = await import("../src/llm");
  const s = new SentenceSplitter();
  assert.deepEqual(s.push("Hi there, this is Dr. Lopez's office. I have 2"), ["Hi there, this is Dr. Lopez's office."]);
  assert.deepEqual(s.push(".30 PM open. Does that work? "), ["I have 2.30 PM open.", "Does that work?"]);
  assert.equal(s.flush(), null);
});

test("every greeting says who's calling, that it's recorded for monitoring, and that it's an AI", async () => {
  const { withDisclosure, disclosure, openingLine } = await import("../src/prompts");
  const d = disclosure("Smile Dental");
  assert.match(d, /This call is from Smile Dental/);
  assert.match(d, /recording this call for monitoring purposes/);
  assert.equal(withDisclosure("Thank you for calling Smile Dental. How can I help you today?", "Smile Dental"), `Thank you for calling Smile Dental. ${d} How can I help you today?`);
  const own = "Hi, Smile Dental, this is the AI assistant and calls are recorded. How can I help?";
  assert.equal(withDisclosure(own, "Smile Dental"), own);
  const out = openingLine({ purpose: "NO_SHOW_REBOOK", clinic: { name: "Smile Dental" }, patient: { firstName: "Ana" } } as any);
  assert.match(out, /^Hi, this call is from Smile Dental, and we're recording this call for monitoring purposes\./);
  assert.match(out, /May I ask who I'm speaking with\?$/);
});

test("tools per call type", async () => {
  const { toolsFor } = await import("../src/tools");
  const names = (p: string, t: boolean) => toolsFor(p, t).map((x) => x.function.name);
  assert.ok(names("RECEPTION", true).includes("transfer_to_staff"));
  assert.ok(!names("RECEPTION", false).includes("transfer_to_staff"));
  assert.ok(names("RECEPTION", false).includes("verify_caller"));
  assert.ok(names("FEEDBACK", false).includes("save_feedback"));
  assert.ok(!names("NO_SHOW_REBOOK", false).includes("cancel_appointment"));
});

test("hours text", async () => {
  const { hoursText } = await import("../src/prompts");
  const t = hoursText({ mon: [["08:00", "12:30"], ["13:30", "17:00"]] });
  assert.match(t, /Monday: 8 AM to 12:30 PM, 1:30 PM to 5 PM/);
  assert.match(t, /Sunday: closed/);
});

test("recorder mixes both sides into a playable WAV and drops unplayed AI audio on barge-in", async () => {
  const { Recorder } = await import("../src/recorder");
  const r = new Recorder(60);
  r.addCaller(Buffer.alloc(8000, 0xff)); // 1 s of caller silence
  r.addAi(Buffer.alloc(16000, 0x00)); // 2 s of loud AI audio queued at once
  r.clear(); // caller barged in right away: the queued AI audio was never heard
  const wav = r.toWav();
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(20), 1, "PCM");
  assert.equal(wav.readUInt32LE(24), 8000);
  assert.ok(r.seconds >= 0.99 && r.seconds < 1.5, `about 1 s long, got ${r.seconds}`);
});

test("reception prompt: insurance list, clinic rules, listen-first, honest about texts; demo mode", async () => {
  const { buildPrompt } = await import("../src/prompts");
  const s: any = {
    callId: "c1", purpose: "RECEPTION", patient: null, services: [], providers: [],
    clinic: { name: "Demo Family Dental", businessHours: {}, insuranceAccepted: "Delta Dental PPO", clinicRules: "No implants on Fridays", nowLocal: "Monday", todayISO: "2026-12-07" },
  };
  const p = buildPrompt(s);
  assert.match(p, /Delta Dental PPO/);
  assert.match(p, /No implants on Fridays/);
  assert.match(p, /Listen first/);
  assert.match(p, /confirmationText: true/);
  process.env.DEMO_MODE = "1";
  try {
    const d = buildPrompt(s);
    assert.match(d, /follow-up calls/);
    assert.match(d, /Shall I book it\?/);
  } finally {
    delete process.env.DEMO_MODE;
  }
});

test("v6: Spanish clinics get the Spanish block + bilingual greeting; English clinics don't", async () => {
  const { buildPrompt, openingLine } = await import("../src/prompts");
  const { config } = await import("../src/config");
  const s: any = {
    callId: "c2", purpose: "RECEPTION", patient: null, services: [], providers: [],
    clinic: { name: "Demo Family Dental", businessHours: {}, nowLocal: "Monday", todayISO: "2026-12-07", spanish: true },
  };
  assert.match(buildPrompt(s), /Latin American Spanish/);
  assert.match(openingLine(s), /Para español/);
  assert.match(openingLine(s), /AI assistant/, "disclosure still in English first");
  s.clinic.spanish = false;
  assert.doesNotMatch(buildPrompt(s), /Latin American Spanish/);
  assert.doesNotMatch(openingLine(s), /español/);
  assert.match(config.deepgram.spanishVoice, /^aura-2-\w+-es$/, "a code-switching Aura-2 Spanish voice");
});

test("nexhealth: livePms instructs checking live slots and honoring pendingSync/fallbackRequest", async () => {
  const { buildPrompt } = await import("../src/prompts");
  const s: any = {
    callId: "c-nex", purpose: "RECEPTION", patient: null, services: [], providers: [], openSlots: [],
    clinic: { name: "Nex Dental", businessHours: {}, nowLocal: "Tuesday", todayISO: "2026-12-16", livePms: true },
  };
  const p = buildPrompt(s);
  assert.match(p, /Live calendar is connected via PMS/);
  assert.match(p, /pendingSync: true/);
  assert.match(p, /fallbackRequest: true/);
});

test("v6: recall calls use the recall prompt, confirm identity first and mention the last visit", async () => {
  const { buildPrompt, openingLine } = await import("../src/prompts");
  const s: any = {
    callId: "c3", purpose: "RECALL", patient: { firstName: "Ana", monthsSinceVisit: 9 }, services: [], providers: [],
    clinic: { name: "Demo Family Dental", businessHours: {}, nowLocal: "Monday", todayISO: "2026-12-07" },
  };
  const p = buildPrompt(s);
  assert.match(p, /due for a checkup/);
  assert.match(p, /9 months/);
  assert.match(p, /opt_out_calls/);
  assert.match(openingLine(s), /May I ask who I'm speaking with\?/);
  assert.doesNotMatch(openingLine(s), /Ana/, "C-7: neutral outbound opener never leaks patient name before verification");
});

test("P1-2 & P1-9: SentenceSplitter preserves abbreviations/decimals and toSpeech formats times", async () => {
  const { SentenceSplitter } = await import("../src/llm");
  const { toSpeech } = await import("../src/tts");
  const sp = new SentenceSplitter();
  const out = [
    ...sp.push("See you at 9 a.m. in the morning with Dr. Patel at No. 5 Main Street. "),
    ...sp.push("Your copay is 99.50 dollars."),
  ];
  const tail = sp.flush();
  if (tail) out.push(tail);
  assert.equal(out.length, 2);
  assert.equal(out[0], "See you at 9 a.m. in the morning with Dr. Patel at No. 5 Main Street.");
  assert.equal(out[1], "Your copay is 99.50 dollars.");
  assert.equal(toSpeech("9:00 AM and 2:30 p.m."), "9 A M and 2 30 P M.");
  assert.equal(toSpeech("At 9:30 a.m. tomorrow"), "At 9 30 A M tomorrow");
});

test("C-7: outbound calls include verify_caller tool", async () => {
  const { toolsFor } = await import("../src/tools");
  for (const purpose of ["NO_SHOW_REBOOK", "RECALL", "FEEDBACK"]) {
    const names = toolsFor(purpose, false).map((t) => t.function.name);
    assert.ok(names.includes("verify_caller"), `${purpose} should include verify_caller`);
  }
});

test("M-1: default openingLine includes full disclosure (clinic name, recording, AI assistant)", async () => {
  const { openingLine } = await import("../src/prompts");
  const s: any = {
    callId: "c4", purpose: "RECEPTION", patient: null, services: [], providers: [],
    clinic: { name: "Smile Studio", businessHours: {}, nowLocal: "Monday", todayISO: "2026-12-07" },
  };
  const line = openingLine(s);
  assert.match(line, /Smile Studio/);
  assert.match(line, /record/i);
  assert.match(line, /AI assistant/i);

  // Custom greeting missing clinic name still gets disclosure
  s.clinic.greeting = "Hello! I'm the AI assistant and this call is recorded.";
  assert.match(openingLine(s), /This call is from Smile Studio/);
});

test("P0-4: CallSession attaches STT error listener in constructor before connect", async () => {
  const { CallSession } = await import("../src/call");
  const { EventEmitter } = await import("node:events");
  const fakeWs: any = new EventEmitter();
  fakeWs.send = () => {};
  fakeWs.close = () => {};
  const cs = new CallSession(fakeWs, "stream-1", "uuid-1", {
    direction: "INBOUND",
    from: "+13125550100",
    to: "+13125550101",
    session: new Promise(() => {}), // never resolves
  });
  // Emitting error on internal stt before start() must NOT throw unhandled 'error' event
  assert.doesNotThrow(() => {
    (cs as any).stt.emit("error", new Error("early stt failure"));
  });
  await cs.finish("test cleanup", false);
});

test("X-1: enforceVoiceProductionSecurity throws when https publicUrl lacks Plivo creds", async () => {
  const { config, enforceVoiceProductionSecurity } = await import("../src/config");
  const prevUrl = config.publicUrl;
  const prevToken = config.plivo.authToken;
  try {
    config.publicUrl = "https://voice.example.com";
    config.plivo.authToken = "";
    assert.throws(() => enforceVoiceProductionSecurity(), /Voice production security check failed/);
  } finally {
    config.publicUrl = prevUrl;
    config.plivo.authToken = prevToken;
  }
});

test("booking-only Name/DOB rule and returning-caller greeting (Option B)", async () => {
  const { buildPrompt, openingLine } = await import("../src/prompts");
  const { TOOLS } = await import("../src/tools");
  const baseClinic = { name: "Smile Studio", businessHours: {}, nowLocal: "Monday", todayISO: "2026-12-07" };

  // New caller: must not ask name/DOB before checking slots; generic greeting
  const fresh: any = { callId: "c-new", purpose: "RECEPTION", patient: null, callerHint: null, services: [], providers: [], clinic: { ...baseClinic } };
  const promptNew = buildPrompt(fresh);
  assert.match(promptNew, /NEVER ask for their name or date of birth first/i);
  assert.match(promptNew, /ONLY when booking the chosen slot/i);
  assert.doesNotMatch(promptNew, /before checking or offering slots\. For new bookings/i);
  assert.match(TOOLS.verify_caller.function.description, /never call this for new bookings or slot availability/i);
  assert.match(openingLine(fresh), /^Hi, thanks for calling Smile Studio!/);

  // Returning single caller: openingLine greets by first name immediately; prompt keeps using name
  const returning: any = {
    callId: "c-ret", purpose: "RECEPTION", patient: null,
    callerHint: { firstName: "Sarah", multipleOnPhone: false },
    services: [], providers: [], clinic: { ...baseClinic },
  };
  const openRet = openingLine(returning);
  assert.match(openRet, /^Hi Sarah, thanks for calling Smile Studio!/);
  assert.match(openRet, /record/i);
  assert.match(openRet, /AI assistant/i);
  const promptRet = buildPrompt(returning);
  assert.match(promptRet, /Returning caller: Sarah/);
  assert.match(promptRet, /do NOT ask for their first name again/);

  // Custom clinic greeting also gets personalized with disclosure intact
  returning.clinic.greeting = "Thank you for calling Smile Studio. How can I help you today?";
  const openCustom = openingLine(returning);
  assert.match(openCustom, /^Hi Sarah! Thank you for calling Smile Studio\./);
  assert.match(openCustom, /This call is from Smile Studio/);

  // Shared family phone: openingLine stays neutral; prompt instructs confirming who is calling
  const family: any = {
    callId: "c-fam", purpose: "RECEPTION", patient: null,
    callerHint: { firstName: "Sarah", multipleOnPhone: true, possibleNames: ["Sarah", "Emma"] },
    services: [], providers: [], clinic: { ...baseClinic },
  };
  assert.match(openingLine(family), /^Hi, thanks for calling Smile Studio!/);
  const promptFam = buildPrompt(family);
  assert.match(promptFam, /Sarah, Emma/);
  assert.match(promptFam, /Am I speaking with Sarah\?/);

  // Outbound calls never leak name in openingLine even if callerHint is present
  const outRecall: any = {
    callId: "c-out", purpose: "RECALL", patient: { firstName: "Sarah" },
    callerHint: { firstName: "Sarah", multipleOnPhone: false },
    services: [], providers: [], clinic: { ...baseClinic },
  };
  assert.doesNotMatch(openingLine(outRecall), /Sarah/);
});

test("shouldAutoHangup handles markdown formatting, cleanSpeechText, duplicate guard prompt, and xAI prod block", async () => {
  const { shouldAutoHangup } = await import("../src/call");
  const { cleanSpeechText } = await import("../src/tts");
  const { buildPrompt } = await import("../src/prompts");
  const { config, enforceVoiceProductionSecurity } = await import("../src/config");

  assert.equal(cleanSpeechText("*Goodbye!* Check _this_ `slot`"), "Goodbye! Check this slot");
  assert.equal(shouldAutoHangup("*Goodbye!*", "Nothing else, thank you"), true);
  assert.equal(shouldAutoHangup("Have a great day! *", "No, I'm good"), true);
  assert.equal(shouldAutoHangup("See you Thursday!", "Thursday works"), false);

  const p = buildPrompt({
    callId: "c-dup", purpose: "RECEPTION", patient: null, callerHasUpcoming: true, services: [], providers: [],
    clinic: { name: "Smile Studio", businessHours: {}, nowLocal: "Monday", todayISO: "2026-12-07" },
  } as any);
  assert.match(p, /already has an upcoming appointment on file/);
  assert.match(p, /additionalVisit true/);
  assert.match(p, /Offer at most two times at once/);

  const prevUrl = config.publicUrl;
  const prevProv = config.llm.provider;
  const prevBase = config.llm.baseUrl;
  const prevDemo = config.demoMode;
  try {
    config.publicUrl = "https://voice.example.com";
    config.llm.provider = "xai";
    config.llm.baseUrl = "https://api.x.ai/v1";
    config.demoMode = false;
    assert.throws(() => enforceVoiceProductionSecurity(), /xAI has no BAA/);
  } finally {
    config.publicUrl = prevUrl;
    config.llm.provider = prevProv;
    config.llm.baseUrl = prevBase;
    config.demoMode = prevDemo;
  }
});
