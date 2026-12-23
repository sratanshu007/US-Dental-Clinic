"use client";

import type { ApiDetail } from "./api";

const NANP_E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const COMMON_PASSWORDS = new Set([
  "123456789012", "password1234", "password12345", "qwertyuiop12",
  "welcome12345", "dental123456", "admin1234567", "letmein12345", "changeme1234",
]);

export const US_TIMEZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
];

/** Mirrors api/src/lib/phone.ts normalizeUsPhone logic and rejects invalid letters. */
export function isValidUsPhone(input: string): boolean {
  const withoutExt = input.trim().replace(/\s*(?:ext\.?|x)\s*\d+$/i, "").trim();
  if (!withoutExt) return false;
  // Reject alphabetic characters (e.g. "wfffe43" or "210abc5550")
  if (/[a-zA-Z]/.test(withoutExt)) return false;
  if (withoutExt.startsWith("+") && !withoutExt.startsWith("+1")) return false;
  const digits = withoutExt.replace(/\D/g, "");
  let e164: string | null = null;
  if (digits.length === 10) e164 = `+1${digits}`;
  else if (digits.length === 11 && digits.startsWith("1")) e164 = `+${digits}`;
  if (!e164 || !NANP_E164.test(e164)) return false;
  if (e164.slice(3, 5) === "11") return false;
  return true;
}

export function usPhoneError(raw: string, required: boolean, label = "Phone number"): string | null {
  const v = raw.trim();
  if (!v) return required ? `${label} is required` : null;
  if (!isValidUsPhone(v)) return `Enter a valid 10-digit US ${label.toLowerCase()} (e.g. (210) 555-0142)`;
  return null;
}

export function emailError(raw: string, required: boolean): string | null {
  const v = raw.trim();
  if (!v) return required ? "Email address is required" : null;
  if (!EMAIL_RE.test(v)) return "Enter a valid email address (e.g. doctor@clinic.com)";
  return null;
}

/** Mirrors api/src/lib/password.ts passwordProblem checks. */
export function passwordError(pw: string, ctx: { email?: string; name?: string } = {}): string | null {
  if (!pw) return "Temporary password is required";
  if (pw.length < 12) return `Use at least 12 characters (${12 - pw.length} more needed)`;
  if (pw.length > 200) return "Password is too long";
  const lower = pw.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return "That password is too common — choose something unique";
  if (/^(.)\1+$/.test(pw)) return "Cannot use the same character repeated";
  if (new Set(pw).size < 6) return "Use at least 6 different characters";
  const local = ctx.email?.split("@")[0]?.toLowerCase() ?? "";
  if (local.length >= 4 && lower.includes(local)) return "Do not include the email address in the password";
  const words = (ctx.name ?? "").toLowerCase().split(/\s+/).filter((w) => w.length >= 4);
  if (words.some((w) => lower.includes(w))) return "Do not include the owner's name in the password";
  return null;
}

export function dobError(raw: string, required = false): string | null {
  const v = raw.trim();
  if (!v) return required ? "Date of birth is required" : null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return "Use YYYY-MM-DD format";
  const yr = Number(v.slice(0, 4));
  const today = new Date().toISOString().slice(0, 10);
  if (yr < 1900 || v > today) return "Enter a realistic past date of birth";
  return null;
}

/** Map backend 400 Zod `details` and 400/409 conflict strings onto form field keys. */
export function mapClinicApiErrors(
  err: { message?: string; details?: ApiDetail[] },
  pathMap: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(err?.details)) {
    for (const d of err.details) {
      const joined = Array.isArray(d.path) ? d.path.join(".") : "";
      const key = pathMap[joined];
      if (key && d.message) out[key] = d.message;
    }
  }
  const msg = String(err?.message ?? "");
  if (/AI phone number|Plivo/i.test(msg) && !out.aiPhoneNumber) out.aiPhoneNumber = msg;
  else if (/transfer number/i.test(msg) && !out.transferNumber) out.transferNumber = msg;
  else if (/timezone/i.test(msg) && !out.timezone) out.timezone = msg;
  else if (/owner email|already registered/i.test(msg) && !out.ownerEmail) out.ownerEmail = msg;
  else if (/password/i.test(msg) && !out.ownerPassword) out.ownerPassword = msg;
  else if (/NexHealth/i.test(msg)) {
    if (!out.pmsSubdomain) out.pmsSubdomain = msg;
    if (!out.pmsLocationId) out.pmsLocationId = "Verify Location ID";
  }
  return out;
}
