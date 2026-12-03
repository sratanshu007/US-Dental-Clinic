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
  assert.ok(names("RECEPTION", true).includes("get_available_slots"));
  assert.ok(names("RECEPTION", true).includes("book_slot"));
  assert.ok(!names("RECEPTION", true).includes("check_availability"));
  assert.ok(!names("RECEPTION", true).includes("book_appointment"));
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

test("prompts require checking live DB slots and have no hardcoded slot lists", async () => {
  const { buildPrompt } = await import("../src/prompts");
  const { DEFAULT_DEMO_SESSION, tool } = await import("../src/apiClient");

  assert.equal((DEFAULT_DEMO_SESSION as any).upcomingSlots, undefined, "no hardcoded upcomingSlots on demo session");

  const prev = process.env.DEMO_MODE;
  try {
    process.env.DEMO_MODE = "0";
    const prod = buildPrompt(DEFAULT_DEMO_SESSION);
    assert.match(prod, /Never invent times/i);
    assert.match(prod, /Always call get_available_slots first/i);
    assert.match(prod, /at most 3/i);
    assert.match(prod, /book_slot/);
    assert.doesNotMatch(prod, /Upcoming available appointment slots/);

    process.env.DEMO_MODE = "1";
    const demo = buildPrompt(DEFAULT_DEMO_SESSION);
    assert.match(demo, /Never invent times/i);
    assert.match(demo, /Always call get_available_slots first/i);
    assert.match(demo, /at most 3/i);
    assert.match(demo, /book_slot/);
    assert.doesNotMatch(demo, /Upcoming available appointment slots/);
  } finally {
    if (prev === undefined) delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE = prev;
  }

  // Verify unreachable API does not invent fake slots
  const unreachable = await tool("get_available_slots", "nonexistent-call", {});
  assert.equal(unreachable.ok, false);
  assert.deepEqual(unreachable.slots, []);
});

test("TtsStream.clear() is a safe no-op when idle so subsequent audio is not dropped", async () => {
  const { TtsStream } = await import("../src/tts");
  const stream = new TtsStream();
  stream.clear();
  assert.equal((stream as any).clearing, false);
});

test("speakerphone echo guard and question-reply backchannel handling", async () => {
  const { isEchoMatch, shouldIgnoreBackchannel } = await import("../src/call");

  const recent = ["let me check whats open for cleaning services just a moment please"];
  assert.equal(isEchoMatch("Just a moment please.", recent, true), true, "speakerphone echo of filler must be dropped");
  assert.equal(isEchoMatch("Tomorrow at 10 AM", ["i have tomorrow at 10 am or 2 pm"], true), false, "short caller time choice must NOT be dropped");

  assert.equal(
    shouldIgnoreBackchannel("Yes.", {
      hasUserBuf: false,
      isAiTalking: true,
      isLlmGenerating: false,
      lastAiReply: "So that's John for tomorrow at 9:30 AM. Shall I book it?",
    }),
    false,
    "single-word confirmation after a question must NOT be dropped",
  );
  assert.equal(
    shouldIgnoreBackchannel("okay", {
      hasUserBuf: false,
      isAiTalking: true,
      isLlmGenerating: true,
      lastAiReply: "Thank you for calling Demo Family Dental.",
    }),
    true,
    "listening okay while AI is actively streaming is ignored",
  );
});

test("memory context and new booking/tool schemas are wired into prompts and tools", async () => {
  const { buildPrompt } = await import("../src/prompts");
  const { DEFAULT_DEMO_SESSION } = await import("../src/apiClient");
  const { TOOLS, toolsFor } = await import("../src/tools");

  assert.ok("partOfDay" in TOOLS.get_available_slots.function.parameters.properties);
  assert.ok("smsConsent" in TOOLS.book_slot.function.parameters.properties);
  assert.ok("insurance" in TOOLS.book_slot.function.parameters.properties);
  assert.ok(toolsFor("RECEPTION", false).some((t) => t.function.name === "save_patient_note"));

  const prev = process.env.DEMO_MODE;
  try {
    process.env.DEMO_MODE = "0";
    const p = buildPrompt({
      ...DEFAULT_DEMO_SESSION,
      memory: {
        priorCallsCount: 2,
        lastCallOutcome: "LEAD",
        openInquiry: {
          stage: "NEW",
          stageLabel: "New inquiry",
          interest: "Invisalign consult",
          tags: ["Invisalign"],
          recentNotes: ["Asked about monthly payments"],
        },
        hasNeedsReschedule: true,
      },
    });
    assert.match(p, /Previous context memory/);
    assert.match(p, /Invisalign consult/);
    assert.match(p, /Asked about monthly payments/);
    assert.match(p, /needs reschedule/i);
  } finally {
    if (prev === undefined) delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE = prev;
  }
});
