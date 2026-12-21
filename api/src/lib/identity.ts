// Caller identity check helpers. Caller ID can be spoofed, so before the AI reads out or changes an
// existing appointment the caller must give the name on file AND date of birth (or last name, for
// patients without a DOB on file yet).
import crypto from "node:crypto";
import { DateTime } from "luxon";
import { config } from "../config";

// Separate keys derived from the master key, so a DOB/phone hash can't be reversed with the encryption key alone
const HMAC_KEY = crypto.createHmac("sha256", Buffer.from(config.encryptionKey, "hex")).update("dob-hmac-v1").digest();
const PHONE_HMAC_KEY = crypto.createHmac("sha256", Buffer.from(config.encryptionKey, "hex")).update("phone-hmac-v1").digest();

/** Normalize a date of birth to YYYY-MM-DD, or null if it isn't a plausible DOB. */
export function normalizeDob(input: string | null | undefined): string | null {
  if (!input) return null;
  // Strip English ordinal suffixes (1st, 2nd, 3rd, 12th) and collapse extra whitespace
  const s = input.trim().replace(/\b(\d{1,2})(st|nd|rd|th)\b/gi, "$1").replace(/\s+/g, " ");
  const formats = [
    "yyyy-M-d", "yyyy/M/d", "yyyy.M.d",
    "M/d/yyyy", "M-d-yyyy", "M.d.yyyy",
    "M/d/yy", "M-d-yy", "M.d.yy",
    "LLLL d yyyy", "LLLL d, yyyy", "LLL d yyyy", "LLL d, yyyy",
    "d LLLL yyyy", "d LLL yyyy",
  ];
  const nowUtc = DateTime.utc();
  for (const f of formats) {
    let d = DateTime.fromFormat(s, f, { zone: "utc", locale: "en-US" });
    if (d.isValid) {
      if (f.endsWith("yy") && !f.endsWith("yyyy") && d.year > nowUtc.year) {
        d = d.minus({ years: 100 });
      }
      const age = nowUtc.diff(d, "years").years;
      if (age < 0 || age > 120) return null;
      return d.toISODate();
    }
  }
  return null;
}

export function dobHash(dob: string): string {
  return crypto.createHmac("sha256", HMAC_KEY).update(dob).digest("hex");
}

export function phoneHash(clinicId: string, phone: string): string {
  return crypto.createHmac("sha256", PHONE_HMAC_KEY).update(`${clinicId}:${phone}`).digest("hex");
}

export function hashesEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

const norm = (s: string | null | undefined) =>
  (s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}]/gu, "");

/** Loose first-name match: "Jon" vs "John" is not a match; case, accents and spaces are ignored. */
export function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = norm(a), y = norm(b);
  return !!x && x === y;
}

export const MAX_VERIFY_ATTEMPTS = 5;
export const VERIFY_LOCK_MINUTES = 30;

export interface InboundCallerHint {
  firstName: string;
  multipleOnPhone: boolean;
  possibleNames?: string[];
}

function cleanFirstName(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim().replace(/\s+/g, " ");
  if (!s) return null;
  const first = s.split(" ")[0].replace(/^[,.;:!?'"-]+|[,.;:!?'"-]+$/g, "");
  if (!first || first.length > 60) return null;
  if (/^(unknown|caller|patient|none|n\/a|na)$/i.test(first)) return null;
  return first;
}

/**
 * Pick a non-sensitive greeting name hint for a returning inbound phone number from prior
 * patients and CRM inquiry leads, flagging when multiple people share the same phone number.
 */
export function selectInboundCallerHint(input: {
  patients: Array<{ id: string; firstName: string | null; updatedAt?: Date | null; createdAt?: Date | null }>;
  leads: Array<{ name: string | null; patientId?: string | null; lastActivityAt?: Date | null; createdAt?: Date | null }>;
  priorCalls: Array<{ patientId: string | null }>;
}): InboundCallerHint | null {
  const uniqueNames: string[] = [];
  const pushUnique = (candidate: string | null) => {
    if (!candidate) return;
    if (!uniqueNames.some((n) => sameName(n, candidate))) uniqueNames.push(candidate);
  };

  const namedPatients = input.patients
    .map((p) => ({ ...p, cleanName: cleanFirstName(p.firstName) }))
    .filter((p): p is typeof p & { cleanName: string } => !!p.cleanName);

  for (const p of namedPatients) pushUnique(p.cleanName);

  const namedLeads = input.leads
    .map((l) => ({ ...l, cleanName: cleanFirstName(l.name) }))
    .filter((l): l is typeof l & { cleanName: string } => !!l.cleanName);

  for (const l of namedLeads) pushUnique(l.cleanName);

  if (!uniqueNames.length) return null;
  if (uniqueNames.length === 1) {
    return { firstName: uniqueNames[0], multipleOnPhone: false };
  }

  let preferred: string | null = null;
  for (const c of input.priorCalls) {
    if (!c.patientId) continue;
    const hit = namedPatients.find((p) => p.id === c.patientId);
    if (hit) { preferred = hit.cleanName; break; }
  }
  preferred ??= namedPatients[0]?.cleanName ?? namedLeads[0]?.cleanName ?? uniqueNames[0];

  return {
    firstName: preferred,
    multipleOnPhone: true,
    possibleNames: uniqueNames.slice(0, 4),
  };
}
