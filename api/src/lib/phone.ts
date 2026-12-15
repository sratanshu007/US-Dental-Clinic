const NANP_E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

/** Normalize a US NANP phone number to E.164 (+1NXXNXXXXXX). Returns null if invalid or non-US. */
export function normalizeUsPhone(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim().replace(/\s*(?:ext\.?|x)\s*\d+$/i, "").trim();
  if (trimmed.startsWith("+") && !trimmed.startsWith("+1")) return null;
  const digits = trimmed.replace(/\D/g, "");
  let e164: string | null = null;
  if (digits.length === 10) e164 = `+1${digits}`;
  else if (digits.length === 11 && digits.startsWith("1")) e164 = `+${digits}`;
  if (!e164 || !NANP_E164.test(e164)) return null;
  // Reject N11 area codes (e.g. 911, 411)
  if (e164.slice(3, 5) === "11") return null;
  return e164;
}

/** Generic E.164 normalizer for non-US numbers (explicitly separate from US NANP). */
export function normalizeE164(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim().replace(/\s*(?:ext\.?|x)\s*\d+$/i, "").trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+") && digits.length >= 10 && digits.length <= 15) return `+${digits}`;
  return null;
}

/** "+12105550142" -> "(210) 555-0142" */
export function formatUsPhone(e164: string): string {
  const d = e164.replace(/\D/g, "").slice(-10);
  if (d.length !== 10) return e164;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

/** Last 4 digits only — safe to show in logs and notifications. */
export const maskPhone = (e164: string) => `***-***-${e164.slice(-4)}`;
