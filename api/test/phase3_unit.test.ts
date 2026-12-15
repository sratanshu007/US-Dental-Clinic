import "./_env";
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeDob, sameName } from "../src/lib/identity";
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

import { clampCallingWindow } from "../src/lib/time";

test("C-1: clampCallingWindow restricts clinic calling hours to 08:00-21:00 legal envelope", () => {
  assert.deepEqual(clampCallingWindow("06:00", "23:00"), { start: "08:00", end: "21:00" });
  assert.deepEqual(clampCallingWindow("09:00", "18:00"), { start: "09:00", end: "18:00" });
});
