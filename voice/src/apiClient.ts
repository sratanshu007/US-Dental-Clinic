// Client for the Node API's /internal endpoints (same contract the Python agent used).
import { config } from "./config";

const headers = { "Content-Type": "application/json", "X-Internal-Key": config.internalApiKey };

async function post(path: string, body: unknown, timeoutMs = 10_000): Promise<Response> {
  return fetch(`${config.apiUrl}/internal${path}`, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
}

export interface CallerHint {
  firstName: string;
  multipleOnPhone: boolean;
  possibleNames?: string[];
}

export interface Session {
  callId: string;
  purpose: "RECEPTION" | "NO_SHOW_REBOOK" | "FEEDBACK" | "RECALL";
  clinic: Record<string, any>;
  services: Array<Record<string, any>>;
  providers: Array<Record<string, any>>;
  openSlots?: Array<{ startAt: string; when: string; provider: string | null }>;
  patient: Record<string, any> | null;
  callerHint?: CallerHint | null;
  /** Inbound: this number has an upcoming visit on file (yes/no only, no details until verify_caller). */
  callerHasUpcoming?: boolean;
  missedAppointment?: Record<string, any> | null;
  features?: Record<string, boolean>;
}

export interface UnavailableSession {
  available: false;
  reason: string;
  fallbackTransfer?: string | null;
}

export type SessionResponse = (Session & { available?: true }) | UnavailableSession;

export async function startCall(direction: string, from: string, to: string, plivoCallUuid: string | null, taskId?: string | null): Promise<SessionResponse> {
  const r = await post("/calls/start", { direction, from, to, plivoCallUuid, taskId: taskId ?? null });
  if (!r.ok) throw new Error(`calls/start ${r.status}`);
  return (await r.json()) as SessionResponse;
}

/** Run an AI tool on the API. Errors come back as {ok:false,error} so the AI can recover. */
// Tools that change data get more time: giving up early could leave a real booking the AI doesn't know about.
const WRITE_TOOLS = new Set(["book_appointment", "reschedule_appointment", "cancel_appointment"]);

export async function tool(name: string, callId: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const clean = Object.fromEntries(Object.entries(args ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ""));
  const timeoutMs = WRITE_TOOLS.has(name) ? Math.max(config.toolTimeoutMs * 2, 10_000) : config.toolTimeoutMs;
  try {
    const r = await post(`/tools/${encodeURIComponent(name)}`, { callId, args: clean }, timeoutMs);
    if (r.status >= 400) {
      let error = "Request failed";
      try { error = ((await r.json()) as any).error ?? error; } catch { /* ignore */ }
      return { ok: false, error };
    }
    return (await r.json()) as Record<string, any>;
  } catch {
    if (WRITE_TOOLS.has(name)) {
      return { ok: false, timeout: true, error: "The schedule didn't confirm in time. Do NOT say it's booked. Tell the caller the front desk will confirm by text or call shortly, and call save_inquiry with their details." };
    }
    return { ok: false, timeout: true, error: "The scheduling system is not responding. Apologize briefly and offer to have the front desk call back (save_inquiry)." };
  }
}

/** What went wrong on a call, for review. Never includes caller words. */
export interface CallQuality {
  turns: number;
  maxReplyMs: number;
  slowReplies: number;
  toolFailures: number;
  responseFailures: number;
  slowTools: number;
}

export async function endCall(callId: string, transcript: string, summary: string | null, durationSec: number, quality?: CallQuality): Promise<void> {
  try { await post(`/calls/${callId}/end`, { transcript, summary, durationSec, quality }); } catch { /* best effort */ }
}

export async function saveSummary(callId: string, summary: string | null): Promise<void> {
  if (!summary) return;
  try { await post(`/calls/${callId}/summary`, { summary }); } catch { /* best effort */ }
}

/** Send the call recording (WAV) to the API, which encrypts and stores it. */
export async function uploadRecording(callId: string, wav: Buffer): Promise<void> {
  try {
    const r = await fetch(`${config.apiUrl}/internal/calls/${callId}/recording`, {
      method: "POST", headers: { "Content-Type": "audio/wav", "X-Internal-Key": config.internalApiKey },
      body: new Uint8Array(wav), signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch (e) {
    console.error("[recording] upload failed", (e as Error).message); // never fail the call over it
  }
}

export async function taskResult(taskId: string, status: string, error: string | null = null): Promise<void> {
  try { await post(`/tasks/${encodeURIComponent(taskId)}/result`, { status, error }); } catch { /* best effort */ }
}

export async function apiReady(): Promise<boolean> {
  try {
    const r = await fetch(`${config.apiUrl}/ready`, { signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch { return false; }
}
