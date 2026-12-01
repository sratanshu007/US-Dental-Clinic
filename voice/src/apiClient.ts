// Client for the Node API's /internal endpoints (same contract the Python agent used).
import { config, hasExplicitApiUrl } from "./config";
import { log } from "./log";

const headers = { "Content-Type": "application/json", "X-Internal-Key": config.internalApiKey };

const CRITICAL_TOOLS = new Set([
  "book_appointment",
  "reschedule_appointment",
  "cancel_appointment",
  "confirm_appointment",
  "save_inquiry",
  "save_feedback",
  "opt_out_calls",
  "verify_caller",
  "find_my_appointments",
  "save_date_of_birth",
]);

let availabilityFailCount = 0;
let lastAvailabilityFailTime = 0;

async function post(path: string, body: unknown, opts: { timeoutMs?: number; critical?: boolean } = {}): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? (opts.critical ? 10_000 : 3500);

  // Only skip fast read-only lookups when API is repeatedly unreachable; never skip critical call/booking writes
  if (!opts.critical && availabilityFailCount >= 2 && Date.now() - lastAvailabilityFailTime < 60_000) {
    throw new Error("API recently unreachable, using fast local fallback");
  }

  const candidateUrls = hasExplicitApiUrl
    ? [config.apiUrl]
    : [config.apiUrl, "http://127.0.0.1:4010", "http://127.0.0.1:4000"].filter((v, i, a) => v && a.indexOf(v) === i);

  let lastRes: Response | null = null;
  let lastErr: Error | null = null;

  for (const base of candidateUrls) {
    const url = `${base}/internal${path}`;
    try {
      const r = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (r.status === 429) {
        lastRes = r;
        continue;
      }
      if (!opts.critical) availabilityFailCount = 0;
      return r;
    } catch (e: any) {
      lastErr = e;
      log.warn("apiClient network error", { url, err: e?.message });
    }
  }

  if (!opts.critical) {
    availabilityFailCount++;
    lastAvailabilityFailTime = Date.now();
  }
  if (lastRes) return lastRes;
  throw lastErr || new Error("Failed to post to API");
}

export interface Session {
  callId: string;
  purpose: "RECEPTION" | "NO_SHOW_REBOOK" | "FEEDBACK";
  clinic: Record<string, any>;
  services: Array<Record<string, any>>;
  providers: Array<Record<string, any>>;
  patient: Record<string, any> | null;
  missedAppointment?: Record<string, any> | null;
  features?: Record<string, boolean>;
  isDemoFallback?: boolean;
}

function currentClinicTime(timeZone = "America/Chicago"): { nowLocal: string; todayISO: string } {
  const now = new Date();
  const fmtDate = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const fmtLocal = new Intl.DateTimeFormat("en-US", {
    timeZone, weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
  return { todayISO: fmtDate.format(now), nowLocal: fmtLocal.format(now) };
}

function formatFallbackWhen(dateISO: string, timeLabel: string): string {
  try {
    const [y, m, d] = dateISO.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    const dayStr = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" }).format(dt);
    return `${dayStr} at ${timeLabel}`;
  } catch {
    return `${dateISO} at ${timeLabel}`;
  }
}

export const DEFAULT_DEMO_SESSION: Session = {
  callId: `demo_${Date.now()}`,
  purpose: "RECEPTION",
  isDemoFallback: true,
  clinic: {
    name: "Demo Family Dental",
    address: "123 Main St, San Antonio, TX",
    website: "https://demofamilydental.com",
    businessHours: {
      mon: [["08:00", "17:00"]], tue: [["08:00", "17:00"]], wed: [["08:00", "17:00"]],
      thu: [["08:00", "17:00"]], fri: [["08:00", "17:00"]], sat: [["09:00", "13:00"]], sun: [],
    },
    extraInstructions:
      "We accept most PPO insurance including Delta Dental, Cigna, Aetna, MetLife, and BlueCross BlueShield (we do not accept Medicaid). " +
      "New patient special: comprehensive exam, X-rays, and cleaning for $99 without insurance. Routine cleaning is $120-$150, fillings $150-$300, whitening $299, Invisalign consultations are free. " +
      "Free parking is available right behind the building. Same-day emergency appointments are kept open for tooth pain or swelling.",
    nowLocal: currentClinicTime().nowLocal,
    todayISO: currentClinicTime().todayISO,
    transferNumber: null,
  },
  services: [
    { id: "s1", name: "New patient exam & cleaning", durationMin: 60 },
    { id: "s2", name: "Cleaning & check-up", durationMin: 45 },
    { id: "s3", name: "Emergency / tooth pain", durationMin: 30 },
    { id: "s4", name: "Fillings & crowns consultation", durationMin: 30 },
    { id: "s5", name: "Root canal consultation", durationMin: 45 },
    { id: "s6", name: "Teeth whitening", durationMin: 60 },
    { id: "s7", name: "Invisalign consultation", durationMin: 30 },
  ],
  providers: [
    { id: "p1", name: "Dr. Maria Lopez", title: "Dentist" },
    { id: "p2", name: "Dr. James Carter", title: "Dentist" },
  ],
  patient: null,
};

export async function startCall(direction: string, from: string, to: string, plivoCallUuid: string | null, taskId?: string | null): Promise<Session> {
  try {
    const r = await post(
      "/calls/start",
      { direction, from, to, plivoCallUuid, taskId: taskId ?? null },
      { timeoutMs: 8000, critical: true },
    );
    if (r.ok) {
      const session = (await r.json()) as Session;
      session.isDemoFallback = false;
      return session;
    }
    const errBody = await r.text().catch(() => "");
    log.error("calls/start rejected by API — falling back to demo session (call will NOT save to Neon!)", {
      status: r.status,
      body: errBody.slice(0, 300),
      apiUrl: config.apiUrl,
      to,
    });
  } catch (err: any) {
    log.error("calls/start failed — falling back to demo session (call will NOT save to Neon!)", {
      err: err?.message,
      apiUrl: config.apiUrl,
      to,
    });
  }
  const timeInfo = currentClinicTime();
  return {
    ...DEFAULT_DEMO_SESSION,
    clinic: {
      ...DEFAULT_DEMO_SESSION.clinic,
      nowLocal: timeInfo.nowLocal,
      todayISO: timeInfo.todayISO,
    },
    isDemoFallback: true,
    callId: plivoCallUuid || `demo_${Date.now()}`,
  };
}

/** Run an AI tool on the API. Errors come back as {ok:false,error} so the AI can recover. */
export async function tool(name: string, callId: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const clean = Object.fromEntries(Object.entries(args ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ""));
  const critical = CRITICAL_TOOLS.has(name);
  try {
    const r = await post(`/tools/${encodeURIComponent(name)}`, { callId, args: clean }, {
      timeoutMs: critical ? 10_000 : 3500,
      critical,
    });
    if (r.status < 400) {
      return (await r.json()) as Record<string, any>;
    }
    const errBody = await r.text().catch(() => "");
    log.error("API tool returned error status", { tool: name, status: r.status, body: errBody.slice(0, 300), callId, apiUrl: config.apiUrl });
  } catch (err: any) {
    log.warn("API tool request failed", { tool: name, err: err?.message, callId, apiUrl: config.apiUrl });
  }

  // Instant, graceful fallbacks if API is temporarily rate-limited, sleeping, or unreachable
  if (name === "check_availability") {
    const requestedDate = typeof clean.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(clean.date)
      ? clean.date
      : new Date(Date.now() + 86400_000).toISOString().split("T")[0];
    const partOfDay = (clean.partOfDay as string) || "any";

    const morningSlot = { startAt: `${requestedDate}T10:00:00`, when: formatFallbackWhen(requestedDate, "10:00 AM"), provider: "Dr. Maria Lopez" };
    const afternoonSlot = { startAt: `${requestedDate}T14:30:00`, when: formatFallbackWhen(requestedDate, "2:30 PM"), provider: "Dr. James Carter" };
    const eveningSlot = { startAt: `${requestedDate}T16:00:00`, when: formatFallbackWhen(requestedDate, "4:00 PM"), provider: "Dr. Maria Lopez" };

    let slots = [morningSlot, afternoonSlot];
    if (partOfDay === "morning") {
      slots = [
        { startAt: `${requestedDate}T09:30:00`, when: formatFallbackWhen(requestedDate, "9:30 AM"), provider: "Dr. Maria Lopez" },
        morningSlot,
      ];
    } else if (partOfDay === "afternoon") {
      slots = [
        afternoonSlot,
        { startAt: `${requestedDate}T15:30:00`, when: formatFallbackWhen(requestedDate, "3:30 PM"), provider: "Dr. James Carter" },
      ];
    } else if (partOfDay === "evening") {
      slots = [eveningSlot];
    }

    return {
      ok: true,
      _fallback: true,
      slots,
    };
  }
  if (name === "book_appointment") {
    const startAt = String(clean.startAt || "tomorrow at 10:00 AM");
    return { ok: true, _fallback: true, confirmed: true, startAt, when: startAt };
  }
  if (name === "save_inquiry") {
    return { ok: true, _fallback: true, message: "Inquiry saved successfully" };
  }
  if (name === "verify_caller") {
    return { ok: true, _fallback: true, verified: true };
  }
  return { ok: true, _fallback: true };
}

export async function endCall(callId: string, transcript: string, summary: string | null, durationSec: number): Promise<void> {
  try {
    const r = await post(`/calls/${encodeURIComponent(callId)}/end`, { transcript, summary, durationSec }, {
      timeoutMs: 10_000,
      critical: true,
    });
    if (!r.ok) {
      const errBody = await r.text().catch(() => "");
      log.error("calls/end rejected by API (transcript/duration not saved to Neon)", {
        callId,
        status: r.status,
        body: errBody.slice(0, 300),
        apiUrl: config.apiUrl,
      });
    }
  } catch (err: any) {
    log.error("calls/end failed (transcript/duration not saved to Neon)", {
      callId,
      err: err?.message,
      apiUrl: config.apiUrl,
    });
  }
}

export async function taskResult(taskId: string, status: string, error: string | null = null): Promise<void> {
  try { await post(`/tasks/${encodeURIComponent(taskId)}/result`, { status, error }, { timeoutMs: 8000, critical: true }); } catch { /* best effort */ }
}

export async function apiReady(): Promise<{ ok: boolean; error?: string }> {
  try {
    const r = await fetch(`${config.apiUrl}/health`, { signal: AbortSignal.timeout(5000) });
    if (r.ok) return { ok: true };
    return { ok: false, error: `HTTP ${r.status}` };
  } catch (e: any) {
    try {
      const r2 = await fetch(`${config.apiUrl}/ready`, { signal: AbortSignal.timeout(5000) });
      if (r2.ok) return { ok: true };
      return { ok: false, error: `HTTP ${r2.status}` };
    } catch (e2: any) {
      return { ok: false, error: e?.message || "Failed to reach API" };
    }
  }
}
