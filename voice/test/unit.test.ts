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
  assert.match(out, /Am I speaking with Ana\?$/);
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

test("normalizePhone handles standard US and international numbers", async () => {
  const { normalizePhone } = await import("../src/plivo");
  assert.equal(normalizePhone("2105551234"), "+12105551234");
  assert.equal(normalizePhone("12105551234"), "+12105551234");
  assert.equal(normalizePhone("+1-210-555-1234"), "+12105551234");
  assert.equal(normalizePhone("(210) 555-1234"), "+12105551234");
  assert.equal(normalizePhone("invalid"), null);
});

test("normalizeUrl preserves explicit http schemes for local/VPS endpoints", async () => {
  const { normalizeUrl } = await import("../src/config");
  assert.equal(normalizeUrl("http://127.0.0.1:4010/"), "http://127.0.0.1:4010");
  assert.equal(normalizeUrl("http://localhost:4010"), "http://localhost:4010");
  assert.equal(normalizeUrl("http://api:4000"), "http://api:4000");
  assert.equal(normalizeUrl("127.0.0.1:4010"), "http://127.0.0.1:4010");
  assert.equal(normalizeUrl("api.example.com"), "https://api.example.com");
});

test("US dental clinic prompts enforce confirmation gate, clinic data, and DEMO_MODE switch", async () => {
  const { buildPrompt } = await import("../src/prompts");
  const { DEFAULT_DEMO_SESSION } = await import("../src/apiClient");
  const { LOOKUP_REASSURE, ERROR_FALLBACK } = await import("../src/tts");

  const prev = process.env.DEMO_MODE;
  try {
    process.env.DEMO_MODE = "0";
    const prodPrompt = buildPrompt(DEFAULT_DEMO_SESSION);
    assert.match(prodPrompt, /Demo Family Dental/);
    assert.match(prodPrompt, /Dr\. Maria Lopez/);
    assert.match(prodPrompt, /Delta Dental/);
    assert.match(prodPrompt, /Shall I book it\?/);
    assert.match(prodPrompt, /end_call/);

    process.env.DEMO_MODE = "1";
    const demo = buildPrompt(DEFAULT_DEMO_SESSION);
    assert.match(demo, /Listening comes first/);
    assert.match(demo, /Shall I book it\?/);
    assert.match(demo, /After every visit, I call the patient/);
    assert.match(demo, /Demo Family Dental/);
  } finally {
    if (prev === undefined) delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE = prev;
  }

  assert.equal(LOOKUP_REASSURE, "Yes, I'm here. Just checking that for you.");
  assert.match(ERROR_FALLBACK, /Sorry, I'm having a little trouble/);
});

test("prompts include pre-loaded upcoming slots and offer them without check_availability", async () => {
  const { buildPrompt } = await import("../src/prompts");
  const { DEFAULT_DEMO_SESSION, buildFallbackUpcomingSlots } = await import("../src/apiClient");

  assert.ok(Array.isArray(DEFAULT_DEMO_SESSION.upcomingSlots) && DEFAULT_DEMO_SESSION.upcomingSlots.length >= 2);
  const sundayOnly = buildFallbackUpcomingSlots({ timezone: "America/Chicago", businessHours: { sun: [], mon: [["09:00", "17:00"]] } }, [{ id: "p1", name: "Dr. A" }], { date: "2026-12-06" });
  assert.equal(sundayOnly.length, 0, "closed days produce no fallback slots");

  const prev = process.env.DEMO_MODE;
  try {
    process.env.DEMO_MODE = "0";
    const prod = buildPrompt(DEFAULT_DEMO_SESSION);
    assert.match(prod, /Upcoming available appointment slots/);
    assert.match(prod, /startAt=/);
    assert.match(prod, /WITHOUT calling check_availability/i);

    process.env.DEMO_MODE = "1";
    const demo = buildPrompt(DEFAULT_DEMO_SESSION);
    assert.match(demo, /Upcoming available appointment slots/);
    assert.match(demo, /without calling check_availability/i);
  } finally {
    if (prev === undefined) delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE = prev;
  }
});

test("TtsStream.clear() is a safe no-op when idle so subsequent audio is not dropped", async () => {
  const { TtsStream } = await import("../src/tts");
  const stream = new TtsStream();
  stream.clear();
  assert.equal((stream as any).clearing, false);
});
