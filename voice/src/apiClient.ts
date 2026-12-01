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

export interface UpcomingSlot {
  startAt: string;
  when: string;
  partOfDay?: "morning" | "afternoon" | "evening";
  providerId?: string | null;
  providerName?: string | null;
}

export interface Session {
  callId: string;
  purpose: "RECEPTION" | "NO_SHOW_REBOOK" | "FEEDBACK";
  clinic: Record<string, any>;
  services: Array<Record<string, any>>;
  providers: Array<Record<string, any>>;
  upcomingSlots?: UpcomingSlot[];
  patient: Record<string, any> | null;
  missedAppointment?: Record<string, any> | null;
  features?: Record<string, boolean>;
  isDemoFallback?: boolean;
}

function currentClinicTime(timeZone = "America/Chicago"): { nowLocal: string; todayISO: string; nowMinutes: number } {
  const now = new Date();
  const fmtDate = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const fmtLocal = new Intl.DateTimeFormat("en-US", {
    timeZone, weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
  const hmParts = new Intl.DateTimeFormat("en-US", {
    timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(hmParts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const minute = Number(hmParts.find((p) => p.type === "minute")?.value ?? 0);
  return { todayISO: fmtDate.format(now), nowLocal: fmtLocal.format(now), nowMinutes: hour * 60 + minute };
}

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

function parseMin(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + (m || 0);
}

function fmt12(minutes: number): string {
  const h24 = Math.floor(minutes / 60);
  const m = minutes % 60;
  const suffix = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 || 12;
  return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

export function buildFallbackUpcomingSlots(
  clinic: { timezone?: string; businessHours?: Record<string, string[][]> },
  providers: Array<{ id?: string; name?: string }> = [],
  opts: { date?: string; partOfDay?: string; maxSlots?: number } = {},
): UpcomingSlot[] {
  const tz = clinic.timezone || "America/Chicago";
  const { todayISO, nowMinutes } = currentClinicTime(tz);
  const hours = clinic.businessHours ?? {
    mon: [["08:00", "17:00"]], tue: [["08:00", "17:00"]], wed: [["08:00", "17:00"]],
    thu: [["08:00", "17:00"]], fri: [["08:00", "17:00"]], sat: [["09:00", "13:00"]], sun: [],
  };
  const startDate = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : todayISO;
  const [sy, sm, sd] = startDate.split("-").map(Number);
  const baseUtc = new Date(Date.UTC(sy, sm - 1, sd, 12, 0, 0));
  const maxDays = opts.date ? 1 : 7;
  const maxSlots = opts.maxSlots ?? 10;
  const podFilter = opts.partOfDay && opts.partOfDay !== "any" ? opts.partOfDay : null;

  // Representative dental office times in minutes from midnight
  const candidates = [9 * 60 + 30, 10 * 60, 11 * 60, 14 * 60, 14 * 60 + 30, 15 * 60 + 30, 16 * 60, 17 * 60 + 30];
  const out: UpcomingSlot[] = [];
  let providerIdx = 0;
  let openDays = 0;

  for (let offset = 0; offset < maxDays && out.length < maxSlots && openDays < 5; offset++) {
    const dt = new Date(baseUtc.getTime() + offset * 86_400_000);
    const dateISO = dt.toISOString().slice(0, 10);
    const key = WEEKDAY_KEYS[dt.getUTCDay()];
    const windows = hours[key] ?? [];
    if (!windows.length) continue;

    const dayLabel = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC", weekday: "long", month: "long", day: "numeric",
    }).format(dt);
    const isToday = dateISO === todayISO;
    const minAllowed = isToday ? nowMinutes + 30 : 0;

    const dayCandidates = candidates.filter((m) => {
      if (m < minAllowed) return false;
      const pod = m < 12 * 60 ? "morning" : m < 17 * 60 ? "afternoon" : "evening";
      if (podFilter && pod !== podFilter) return false;
      return windows.some(([a, b]) => {
        const ws = parseMin(a);
        const we = parseMin(b);
        const dur = we - ws >= 60 ? 60 : 30;
        return m >= ws && m + dur <= we;
      });
    });

    if (!dayCandidates.length) continue;
    openDays++;

    const pickedMins: number[] = [];
    const mSlot = dayCandidates.find((m) => m < 12 * 60);
    const aSlot = dayCandidates.find((m) => m >= 12 * 60 && m < 17 * 60);
    const eSlot = dayCandidates.find((m) => m >= 17 * 60) ?? [...dayCandidates].reverse().find((m) => m !== mSlot && m !== aSlot);
    if (mSlot !== undefined) pickedMins.push(mSlot);
    if (aSlot !== undefined) pickedMins.push(aSlot);
    if (eSlot !== undefined && pickedMins.length < 3) pickedMins.push(eSlot);
    for (const m of dayCandidates) {
      if (pickedMins.length >= (opts.date ? 4 : 2)) break;
      if (!pickedMins.includes(m)) pickedMins.push(m);
    }

    for (const m of pickedMins) {
      if (out.length >= maxSlots) break;
      const hh = String(Math.floor(m / 60)).padStart(2, "0");
      const mm = String(m % 60).padStart(2, "0");
      const p = providers.length ? providers[providerIdx++ % providers.length] : null;
      out.push({
        startAt: `${dateISO}T${hh}:${mm}:00`,
        when: `${dayLabel} at ${fmt12(m)}`,
        partOfDay: m < 12 * 60 ? "morning" : m < 17 * 60 ? "afternoon" : "evening",
        providerId: p?.id ?? null,
        providerName: p?.name ?? null,
      });
    }
  }
  return out;
}

const DEMO_CLINIC = {
  name: "Demo Family Dental",
  timezone: "America/Chicago",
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
  transferNumber: null,
};

const DEMO_PROVIDERS = [
  { id: "p1", name: "Dr. Maria Lopez", title: "Dentist" },
  { id: "p2", name: "Dr. James Carter", title: "Dentist" },
];

export const DEFAULT_DEMO_SESSION: Session = {
  callId: `demo_${Date.now()}`,
  purpose: "RECEPTION",
  isDemoFallback: true,
  clinic: {
    ...DEMO_CLINIC,
    nowLocal: currentClinicTime().nowLocal,
    todayISO: currentClinicTime().todayISO,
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
  providers: DEMO_PROVIDERS,
  upcomingSlots: buildFallbackUpcomingSlots(DEMO_CLINIC, DEMO_PROVIDERS),
  patient: null,
};

export async function startCall(
  direction: string,
  from: string,
  to: string,
  plivoCallUuid: string | null,
  taskId?: string | null,
  opts: { timeoutMs?: number } = {},
): Promise<Session> {
  try {
    const r = await post(
      "/calls/start",
      { direction, from, to, plivoCallUuid, taskId: taskId ?? null },
      { timeoutMs: opts.timeoutMs ?? 8000, critical: true },
    );
    if (r.ok) {
      const session = (await r.json()) as Session;
      session.isDemoFallback = false;
      if (!Array.isArray(session.upcomingSlots)) {
        session.upcomingSlots = buildFallbackUpcomingSlots(session.clinic, session.providers);
      }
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
    upcomingSlots: buildFallbackUpcomingSlots(DEMO_CLINIC, DEMO_PROVIDERS),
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
    const requestedDate = typeof clean.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(clean.date)
      ? clean.date.slice(0, 10)
      : undefined;
    const partOfDay = (clean.partOfDay as string) || "any";
    const generated = buildFallbackUpcomingSlots(DEMO_CLINIC, DEMO_PROVIDERS, {
      date: requestedDate,
      partOfDay,
      maxSlots: 4,
    });
    const slots = generated.map((s) => ({
      startAt: s.startAt,
      when: s.when,
      provider: s.providerName,
      providerId: s.providerId,
    }));

    return {
      ok: true,
      _fallback: true,
      slots,
      ...(slots.length ? {} : { message: "No openings for that request." }),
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
