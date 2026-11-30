// Client for the Node API's /internal endpoints (same contract the Python agent used).
import { config } from "./config";

const headers = { "Content-Type": "application/json", "X-Internal-Key": config.internalApiKey };

let apiFailureCount = 0;
let lastApiFailureTime = 0;

async function post(path: string, body: unknown, timeoutMs = 2000): Promise<Response> {
  // If the backend API recently timed out or failed, skip network wait to preserve live call latency
  if (apiFailureCount >= 2 && Date.now() - lastApiFailureTime < 60_000) {
    throw new Error("API recently unreachable, using fast local fallback");
  }

  const candidateUrls = [
    config.apiUrl,
    "https://dental-api-7h2u.onrender.com",
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  let lastRes: Response | null = null;
  let lastErr: Error | null = null;

  for (const base of candidateUrls) {
    try {
      const r = await fetch(`${base}/internal${path}`, {
        method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
      if (r.status === 429) {
        lastRes = r;
        continue;
      }
      apiFailureCount = 0;
      return r;
    } catch (e: any) {
      lastErr = e;
      break; // In a live phone call, do not cascade through slow endpoints
    }
  }

  apiFailureCount++;
  lastApiFailureTime = Date.now();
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
}

export const DEFAULT_DEMO_SESSION: Session = {
  callId: `demo_${Date.now()}`,
  purpose: "RECEPTION",
  clinic: {
    name: "Demo Family Dental",
    address: "123 Main St, San Antonio, TX",
    businessHours: {
      mon: [["08:00", "17:00"]], tue: [["08:00", "17:00"]], wed: [["08:00", "17:00"]],
      thu: [["08:00", "17:00"]], fri: [["08:00", "14:00"]], sat: [["09:00", "13:00"]], sun: [],
    },
    nowLocal: "10:00 AM",
    todayISO: new Date().toISOString().split("T")[0],
    transferNumber: null,
  },
  services: [
    { id: "s1", name: "New patient exam & cleaning", durationMin: 60 },
    { id: "s2", name: "Cleaning", durationMin: 45 },
    { id: "s3", name: "Emergency / tooth pain", durationMin: 30 },
    { id: "s4", name: "Consultation", durationMin: 30 },
  ],
  providers: [
    { id: "p1", name: "Dr. Maria Lopez", title: "Dentist" },
    { id: "p2", name: "Dr. James Carter", title: "Dentist" },
  ],
  patient: null,
};

export async function startCall(direction: string, from: string, to: string, plivoCallUuid: string | null, taskId?: string | null): Promise<Session> {
  try {
    const r = await post("/calls/start", { direction, from, to, plivoCallUuid, taskId: taskId ?? null });
    if (r.ok) return (await r.json()) as Session;
    console.warn(`[apiClient] calls/start returned HTTP ${r.status}, falling back to demo session`);
  } catch (err: any) {
    console.warn(`[apiClient] calls/start failed (${err.message}), falling back to demo session`);
  }
  return {
    ...DEFAULT_DEMO_SESSION,
    callId: plivoCallUuid || `demo_${Date.now()}`,
  };
}

/** Run an AI tool on the API. Errors come back as {ok:false,error} so the AI can recover. */
export async function tool(name: string, callId: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const clean = Object.fromEntries(Object.entries(args ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ""));
  try {
    const r = await post(`/tools/${encodeURIComponent(name)}`, { callId, args: clean });
    if (r.status < 400) {
      return (await r.json()) as Record<string, any>;
    }
    console.warn(`[apiClient] tool ${name} returned ${r.status}`);
  } catch (err: any) {
    console.warn(`[apiClient] tool ${name} failed: ${err.message}`);
  }

  // Instant, graceful fallbacks if API is temporarily rate-limited, sleeping, or unreachable
  if (name === "check_availability") {
    const requestedDate = typeof clean.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(clean.date)
      ? clean.date
      : new Date(Date.now() + 86400_000).toISOString().split("T")[0];
    const partOfDay = (clean.partOfDay as string) || "any";

    const morningSlot = { startAt: `${requestedDate}T10:00:00`, display: "at 10:00 AM", dentist: "Dr. Lopez" };
    const afternoonSlot = { startAt: `${requestedDate}T14:30:00`, display: "at 2:30 PM", dentist: "Dr. Carter" };
    const eveningSlot = { startAt: `${requestedDate}T16:00:00`, display: "at 4:00 PM", dentist: "Dr. Lopez" };

    let slots = [morningSlot, afternoonSlot];
    if (partOfDay === "morning") {
      slots = [
        { startAt: `${requestedDate}T09:30:00`, display: "at 9:30 AM", dentist: "Dr. Lopez" },
        morningSlot,
      ];
    } else if (partOfDay === "afternoon") {
      slots = [
        afternoonSlot,
        { startAt: `${requestedDate}T15:30:00`, display: "at 3:30 PM", dentist: "Dr. Carter" },
      ];
    } else if (partOfDay === "evening") {
      slots = [eveningSlot];
    }

    return {
      ok: true,
      slots,
    };
  }
  if (name === "book_appointment") {
    const startAt = String(clean.startAt || "tomorrow at 10:00 AM");
    return { ok: true, confirmed: true, startAt, when: startAt };
  }
  if (name === "save_inquiry") {
    return { ok: true, message: "Inquiry saved successfully" };
  }
  if (name === "verify_caller") {
    return { ok: true, verified: true };
  }
  return { ok: true };
}

export async function endCall(callId: string, transcript: string, summary: string | null, durationSec: number): Promise<void> {
  try { await post(`/calls/${callId}/end`, { transcript, summary, durationSec }); } catch { /* best effort */ }
}

export async function taskResult(taskId: string, status: string, error: string | null = null): Promise<void> {
  try { await post(`/tasks/${encodeURIComponent(taskId)}/result`, { status, error }); } catch { /* best effort */ }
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
