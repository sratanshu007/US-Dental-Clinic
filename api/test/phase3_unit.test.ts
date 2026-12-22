import "./_env";
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeDob, sameName, selectInboundCallerHint } from "../src/lib/identity";
import { normalizeE164, normalizeUsPhone } from "../src/lib/phone";

test("N-1: normalizeDob accepts common US/ISO/ordinal formats and rejects implausible dates", () => {
  assert.equal(normalizeDob("1985-5-12"), "1985-05-12");
  assert.equal(normalizeDob("5/12/85"), "1985-05-12");
  assert.equal(normalizeDob("May 12th 1985"), "1985-05-12");
  assert.equal(normalizeDob("12 May 1985"), "1985-05-12");
  assert.equal(normalizeDob("1985/05/12"), "1985-05-12");
  assert.equal(normalizeDob("5.12.1985"), "1985-05-12");
  assert.equal(normalizeDob("2099-01-01"), null);
  assert.equal(normalizeDob("1880-01-01"), null);
  assert.equal(normalizeDob("not-a-date"), null);
});

test("N-2: normalizeUsPhone enforces NANP and strips extensions", () => {
  assert.equal(normalizeUsPhone("+1 (210) 555-0142 ext 5"), "+12105550142");
  assert.equal(normalizeUsPhone("2105550142"), "+12105550142");
  assert.equal(normalizeUsPhone("000-000-0000"), null);
  assert.equal(normalizeUsPhone("123-456-7890"), null);
  assert.equal(normalizeUsPhone("+19115550100"), null);
  assert.equal(normalizeUsPhone("+447911123456"), null);
  assert.equal(normalizeE164("+44 7911 123456"), "+447911123456");
});

test("N-3: sameName preserves Unicode letters and ignores punctuation/accents", () => {
  assert.equal(sameName("李明", "李明"), true);
  assert.equal(sameName("Анна", "анна"), true);
  assert.equal(sameName("O'Connor", "oconnor"), true);
  assert.equal(sameName("Jean-Luc", "jeanluc"), true);
  assert.equal(sameName("José", "Jose"), true);
  assert.equal(sameName("Jon", "John"), false);
});

import { evaluateBookingRules } from "../src/lib/bookingGuard";
import { securityProblems } from "../src/lib/securityCheck";
import { clampCallingWindow } from "../src/lib/time";
import { resolveInboundCallerHint } from "../src/services/scheduling";

test("C-1: clampCallingWindow restricts clinic calling hours to 08:00-21:00 legal envelope", () => {
  assert.deepEqual(clampCallingWindow("06:00", "23:00"), { start: "08:00", end: "21:00" });
  assert.deepEqual(clampCallingWindow("09:00", "18:00"), { start: "09:00", end: "18:00" });
});

test("selectInboundCallerHint resolves returning caller from patients, leads, and multi-person phones", () => {
  assert.equal(selectInboundCallerHint({ patients: [], leads: [], priorCalls: [] }), null);
  assert.equal(selectInboundCallerHint({
    patients: [{ id: "p0", firstName: "Unknown" }],
    leads: [{ name: "Caller" }],
    priorCalls: [],
  }), null);

  // Single patient + matching lead shares same first name -> unambiguous
  assert.deepEqual(
    selectInboundCallerHint({
      patients: [{ id: "p1", firstName: "Sarah" }],
      leads: [{ name: "Sarah Miller", patientId: "p1" }],
      priorCalls: [{ patientId: "p1" }],
    }),
    { firstName: "Sarah", multipleOnPhone: false },
  );

  // Inquiry-only caller (lead name without patient name)
  assert.deepEqual(
    selectInboundCallerHint({
      patients: [{ id: "p2", firstName: null }],
      leads: [{ name: "  Rahul Sharma ", patientId: "p2" }],
      priorCalls: [],
    }),
    { firstName: "Rahul", multipleOnPhone: false },
  );

  // Family phone: prefers most recent prior call's patient and flags multipleOnPhone
  assert.deepEqual(
    selectInboundCallerHint({
      patients: [{ id: "p1", firstName: "Sarah" }, { id: "p2", firstName: "Emma" }],
      leads: [],
      priorCalls: [{ patientId: "p2" }],
    }),
    { firstName: "Emma", multipleOnPhone: true, possibleNames: ["Sarah", "Emma"] },
  );
});

test("resolveInboundCallerHint handles invalid numbers, US numbers, and international E.164", async () => {
  assert.equal(await resolveInboundCallerHint("c1", "not-a-phone"), null);

  let queries = 0;
  const fakeQ: any = {
    query: {
      patients: { findMany: async () => { queries++; return []; } },
      leads: { findMany: async () => { queries++; return [{ name: "Priya Verma", patientId: null }]; } },
      calls: { findMany: async () => { queries++; return []; } },
    },
  };
  const intl = await resolveInboundCallerHint("c1", "+44 7911 123456", "call-1", fakeQ);
  assert.equal(queries, 3);
  assert.deepEqual(intl, { firstName: "Priya", multipleOnPhone: false });
});

test("evaluateBookingRules blocks silent duplicates and enforces per-phone upcoming limit", () => {
  assert.deepEqual(
    evaluateBookingRules({ upcomingForPatient: 0, upcomingForPhone: 0, maxUpcomingPerPhone: 3 }),
    { ok: true },
  );
  assert.deepEqual(
    evaluateBookingRules({ upcomingForPatient: 1, upcomingForPhone: 1, maxUpcomingPerPhone: 3 }),
    { ok: false, reason: "duplicate" },
  );
  assert.deepEqual(
    evaluateBookingRules({ upcomingForPatient: 1, upcomingForPhone: 1, maxUpcomingPerPhone: 3, additionalVisit: true }),
    { ok: true },
  );
  assert.deepEqual(
    evaluateBookingRules({ upcomingForPatient: 0, upcomingForPhone: 3, maxUpcomingPerPhone: 3 }),
    { ok: false, reason: "limit" },
  );
});

test("securityProblems rejects repeated single-character ENCRYPTION_KEY", async () => {
  const { config } = await import("../src/config");
  const prevKey = config.encryptionKey;
  try {
    config.encryptionKey = "0".repeat(64);
    const problems = securityProblems({ ...process.env } as any);
    assert.ok(problems.some((x) => /repeated single character/i.test(x)));
  } finally {
    config.encryptionKey = prevKey;
  }
});
