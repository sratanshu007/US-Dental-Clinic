// NexHealth Synchronizer API v3.0.0 client & clinic onboarding helpers.
// Supports Dentrix, Eaglesoft, Open Dental (via Synchronizer), and Cloud PMSes.
// HIPAA & cost rules:
//  - Cache bearer token encrypted in Postgres (`integration_tokens`) for 55 min; refresh on 401.
//  - Cache providers, appointment types, operatories per clinic in DB and refresh nightly.
//  - Log every API call & webhook in `pms_call_logs` ($0.10/call, $0.05/webhook) with ZERO PHI.
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { config } from "../config";
import { db, schema } from "../db";
import type { Appointment, Clinic, NexhealthMasterCache, Patient } from "../db/schema";
import { alert, scrub } from "../lib/alerts";
import { audit } from "../lib/audit";
import { decrypt, encrypt } from "../lib/crypto";
import { sameName } from "../lib/identity";
import { openWindows, speakable } from "../lib/time";
import { notifyClinic } from "./notify";
import { features } from "./plans";
import { sendSms } from "./sms";
import { bookedText } from "./smsText";
import { cancelOpenTasks } from "./tasks";

const TOKEN_KEY = "nexhealth_bearer";
const WEBHOOK_EP_KEY = "nexhealth_webhook_endpoint_id";
const TOKEN_TTL_MS = 55 * 60_000;
export const MAX_SLOT_LOOKUPS_PER_CALL = 2;

export type NexErrorCode = "UNCONFIGURED" | "AUTH" | "SLOT_TAKEN" | "TIMEOUT" | "UPSTREAM";

export class NexhealthError extends Error {
  readonly status?: number;
  readonly code: NexErrorCode;
  constructor(message: string, opts: { status?: number; code: NexErrorCode }) {
    super(message);
    this.status = opts.status;
    this.code = opts.code;
  }
}

export interface NexSlot {
  startAt: string;
  endAt: string;
  label: string;
  providerId: string | null;
  providerName: string | null;
  nexProviderId?: string;
  nexOperatoryId?: string;
}

export function isNexhealthConfigured(): boolean {
  return !!config.nexhealth.apiKey;
}

export function isLiveNexhealthClinic(
  c: Pick<Clinic, "pmsType" | "pmsSyncEnabled" | "pmsSubdomain" | "pmsLocationId" | "plan">,
): boolean {
  return (
    c.pmsType === "NEXHEALTH" &&
    c.pmsSyncEnabled &&
    !!c.pmsSubdomain &&
    !!c.pmsLocationId &&
    features(c).pmsSync
  );
}

/** Cast purely numeric IDs to number for NexHealth JSON bodies while preserving string UUIDs. */
function idValue(v: string | number): string | number {
  return typeof v === "number" ? v : /^\d+$/.test(v) ? Number(v) : v;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let memToken: { value: string; expiresAtMs: number } | null = null;
let inflightToken: Promise<string> | null = null;

export function clearMemTokenCache(): void {
  memToken = null;
  inflightToken = null;
}

async function clearTokenCache(): Promise<void> {
  clearMemTokenCache();
  await db.delete(schema.integrationTokens).where(eq(schema.integrationTokens.key, TOKEN_KEY)).catch(() => {});
}

async function logPmsCall(entry: {
  clinicId?: string | null;
  kind: "API_CALL" | "WEBHOOK";
  endpoint: string;
  statusCode?: number | null;
  latencyMs?: number | null;
  ok: boolean;
  costCents?: number;
}): Promise<void> {
  await db
    .insert(schema.pmsCallLogs)
    .values({
      clinicId: entry.clinicId ?? null,
      provider: "NEXHEALTH",
      kind: entry.kind,
      endpoint: entry.endpoint.split("?")[0].slice(0, 120),
      statusCode: entry.statusCode ?? null,
      latencyMs: entry.latencyMs ?? null,
      ok: entry.ok,
      costCents: entry.costCents ?? (entry.kind === "WEBHOOK" ? 5 : 10),
    })
    .catch(() => {});
}

/** Obtain a cached bearer token (valid ~55m in Postgres encrypted storage) or authenticate fresh. */
export async function getBearerToken(forceRefresh = false): Promise<string> {
  if (!config.nexhealth.apiKey) {
    throw new NexhealthError("NEXHEALTH_API_KEY is not configured", { code: "UNCONFIGURED" });
  }
  const now = Date.now();
  if (!forceRefresh && memToken && memToken.expiresAtMs > now + 60_000) {
    return memToken.value;
  }

  if (!forceRefresh) {
    const row = await db.query.integrationTokens.findFirst({
      where: eq(schema.integrationTokens.key, TOKEN_KEY),
    }).catch(() => null);
    if (row && row.expiresAt.getTime() > now + 60_000) {
      const dec = decrypt(row.tokenEnc);
      if (dec) {
        memToken = { value: dec, expiresAtMs: row.expiresAt.getTime() };
        return dec;
      }
    }
  }

  if (inflightToken) return inflightToken;
  inflightToken = (async () => {
    const started = Date.now();
    let statusCode: number | null = null;
    try {
      const res = await fetch(`${config.nexhealth.apiUrl}/authenticates`, {
        method: "POST",
        headers: {
          "Nex-Api-Version": config.nexhealth.apiVersion,
          Authorization: config.nexhealth.apiKey,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(8_000),
      });
      statusCode = res.status;
      const body = (await res.json().catch(() => ({}))) as any;
      const token = body?.data?.token as string | undefined;
      if (!res.ok || !token) {
        await logPmsCall({ kind: "API_CALL", endpoint: "/authenticates", statusCode, latencyMs: Date.now() - started, ok: false });
        throw new NexhealthError(`NexHealth authentication failed (${res.status})`, { status: res.status, code: "AUTH" });
      }
      const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
      const tokenEnc = encrypt(token)!;
      await db
        .insert(schema.integrationTokens)
        .values({ key: TOKEN_KEY, tokenEnc, expiresAt })
        .onConflictDoUpdate({
          target: schema.integrationTokens.key,
          set: { tokenEnc, expiresAt, updatedAt: new Date() },
        })
        .catch(() => {});
      memToken = { value: token, expiresAtMs: expiresAt.getTime() };
      await logPmsCall({ kind: "API_CALL", endpoint: "/authenticates", statusCode, latencyMs: Date.now() - started, ok: true });
      return token;
    } catch (e) {
      if (e instanceof NexhealthError) throw e;
      await logPmsCall({ kind: "API_CALL", endpoint: "/authenticates", statusCode, latencyMs: Date.now() - started, ok: false });
      throw new NexhealthError(`NexHealth auth request failed: ${scrub((e as Error).message)}`, { code: "TIMEOUT" });
    } finally {
      inflightToken = null;
    }
  })();
  return inflightToken;
}

interface RequestOpts {
  clinicId?: string | null;
  query?: Record<string, string | number | boolean | Array<string | number> | undefined | null>;
  body?: unknown;
  timeoutMs?: number;
  maxRetries?: number;
}

/** Execute an authenticated NexHealth v3.0.0 API request with 401 refresh & bounded retries. */
export async function nexRequest<T = any>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  opts: RequestOpts = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 2;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const url = new URL(`${config.nexhealth.apiUrl}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined && item !== null && item !== "") url.searchParams.append(k, String(item));
      }
    } else if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }

  let authRetried = false;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const token = await getBearerToken(authRetried);
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          "Nex-Api-Version": config.nexhealth.apiVersion,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      await logPmsCall({ clinicId: opts.clinicId, kind: "API_CALL", endpoint: path, statusCode: null, latencyMs: Date.now() - started, ok: false });
      const isAbort = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
      if (!isAbort && attempt < maxRetries) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      throw new NexhealthError(`NexHealth ${method} ${path} timed out or unreachable`, {
        code: isAbort ? "TIMEOUT" : "UPSTREAM",
      });
    }

    const latencyMs = Date.now() - started;
    if (res.status === 401 && !authRetried) {
      await logPmsCall({ clinicId: opts.clinicId, kind: "API_CALL", endpoint: path, statusCode: 401, latencyMs, ok: false });
      await clearTokenCache();
      authRetried = true;
      continue;
    }

    const json = (await res.json().catch(() => null)) as any;
    const apiFailed = !res.ok || json?.code === false;
    await logPmsCall({
      clinicId: opts.clinicId,
      kind: "API_CALL",
      endpoint: path,
      statusCode: res.status,
      latencyMs,
      ok: !apiFailed,
    });

    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      await sleep(250 * 2 ** attempt);
      continue;
    }

    if (apiFailed) {
      const errArr = Array.isArray(json?.error) ? json.error : json?.error ? [String(json.error)] : [];
      const errMsg = scrub(errArr.join("; ") || json?.message || json?.description || `HTTP ${res.status}`);
      const isConflict =
        res.status === 409 ||
        ((res.status === 400 || res.status === 422) && /slot|overlap|unavail|conflict|already booked|not available/i.test(errMsg));
      throw new NexhealthError(`NexHealth ${method} ${path} (${res.status}): ${errMsg}`, {
        status: res.status,
        code: res.status === 401 ? "AUTH" : isConflict ? "SLOT_TAKEN" : "UPSTREAM",
      });
    }
    return json as T;
  }
  throw new NexhealthError(`NexHealth ${method} ${path} failed after retries`, { code: "UPSTREAM" });
}

// ---------------- Institutions & Onboarding ----------------

export interface NexInstitutionLocation {
  id: string;
  name: string;
  timezone?: string;
}

export interface NexInstitution {
  id: string;
  subdomain: string;
  name: string;
  status?: string;
  locations: NexInstitutionLocation[];
}

export async function listInstitutions(): Promise<NexInstitution[]> {
  const json = await nexRequest<any>("GET", "/institutions", { query: { per_page: 100 } });
  const raw = Array.isArray(json?.data) ? json.data : Array.isArray(json?.data?.institutions) ? json.data.institutions : [];
  const out: NexInstitution[] = [];
  for (const inst of raw) {
    const subdomain = String(inst.subdomain ?? "");
    if (!subdomain) continue;
    let locsRaw: any[] = Array.isArray(inst.locations) ? inst.locations : [];
    if (!locsRaw.length) {
      try {
        const locJson = await nexRequest<any>("GET", "/locations", { query: { subdomain, per_page: 50 } });
        locsRaw = Array.isArray(locJson?.data) ? locJson.data : [];
      } catch {
        locsRaw = [];
      }
    }
    out.push({
      id: String(inst.id ?? subdomain),
      subdomain,
      name: String(inst.name ?? subdomain),
      status: inst.status ? String(inst.status) : undefined,
      locations: locsRaw.map((l: any) => ({
        id: String(l.id),
        name: String(l.name ?? `Location ${l.id}`),
        timezone: l.tz ? String(l.tz) : l.timezone ? String(l.timezone) : undefined,
      })),
    });
  }
  return out;
}

export async function getSyncStatus(clinicId: string | null, subdomain: string, locationId: string) {
  const json = await nexRequest<any>("GET", "/sync_status", {
    clinicId,
    query: { subdomain, location_id: locationId },
  });
  const d = json?.data ?? json ?? {};
  const active =
    typeof d?.active === "boolean"
      ? d.active
      : typeof d?.synchronized === "boolean"
        ? d.synchronized
        : String(d?.status ?? d?.sync_status ?? "").toLowerCase() === "active" || json?.code === true;
  return { active: !!active, raw: d };
}

export async function fetchMasterData(clinicId: string, subdomain: string, locationId: string): Promise<NexhealthMasterCache> {
  const [provRes, typeRes, opRes] = await Promise.all([
    nexRequest<any>("GET", "/providers", { clinicId, query: { subdomain, location_id: locationId, per_page: 100 } }),
    nexRequest<any>("GET", "/appointment_types", { clinicId, query: { subdomain, location_id: locationId, per_page: 100 } }),
    nexRequest<any>("GET", "/operatories", { clinicId, query: { subdomain, location_id: locationId, per_page: 100 } }).catch(() => ({ data: [] })),
  ]);

  const rawProvs: any[] = Array.isArray(provRes?.data?.providers) ? provRes.data.providers : Array.isArray(provRes?.data) ? provRes.data : [];
  const rawTypes: any[] = Array.isArray(typeRes?.data?.appointment_types) ? typeRes.data.appointment_types : Array.isArray(typeRes?.data) ? typeRes.data : [];
  const rawOps: any[] = Array.isArray(opRes?.data?.operatories) ? opRes.data.operatories : Array.isArray(opRes?.data) ? opRes.data : [];

  const cache: NexhealthMasterCache = {
    providers: rawProvs
      .filter((p) => !p.inactive)
      .map((p) => ({
        id: String(p.id),
        name: [p.first_name, p.last_name].filter(Boolean).join(" ").trim() || String(p.name ?? `Provider #${p.id}`),
      })),
    appointmentTypes: rawTypes.map((t) => ({
      id: String(t.id),
      name: String(t.name ?? `Type #${t.id}`),
      minutes: typeof t.minutes === "number" ? t.minutes : undefined,
    })),
    operatories: rawOps
      .filter((o) => o.active !== false)
      .map((o) => ({
        id: String(o.id),
        name: String(o.name ?? `Operatory #${o.id}`),
      })),
    refreshedAt: new Date().toISOString(),
  };

  await db
    .update(schema.clinics)
    .set({ pmsMasterCacheJson: cache, pmsLastSyncAt: new Date(), pmsSyncError: null })
    .where(eq(schema.clinics.id, clinicId));

  return cache;
}

export async function testNexhealthConnection(clinic: Clinic) {
  if (!clinic.pmsSubdomain || !clinic.pmsLocationId) {
    throw new NexhealthError("Enter NexHealth Subdomain and Location ID first", { code: "UNCONFIGURED" });
  }
  const [syncStatus, master] = await Promise.all([
    getSyncStatus(clinic.id, clinic.pmsSubdomain, clinic.pmsLocationId).catch((e) => ({ active: false, raw: { error: (e as Error).message } })),
    fetchMasterData(clinic.id, clinic.pmsSubdomain, clinic.pmsLocationId),
  ]);
  return {
    syncStatus,
    providers: master.providers,
    appointmentTypes: master.appointmentTypes,
    operatories: master.operatories,
  };
}

export async function registerWebhookEndpoint(targetUrl: string): Promise<{ id: string; secretKey: string | null }> {
  const json = await nexRequest<any>("POST", "/webhook_endpoints", {
    body: { target_url: targetUrl },
  });
  const d = json?.data ?? json ?? {};
  const id = String(d.id ?? "");
  const secretKey = d.secret_key ? String(d.secret_key) : null;
  if (!id) throw new NexhealthError("NexHealth did not return a webhook endpoint id", { code: "UPSTREAM" });
  await db
    .insert(schema.integrationTokens)
    .values({
      key: WEBHOOK_EP_KEY,
      tokenEnc: encrypt(id)!,
      expiresAt: new Date(Date.now() + 10 * 365 * 86400_000),
    })
    .onConflictDoUpdate({
      target: schema.integrationTokens.key,
      set: { tokenEnc: encrypt(id)!, updatedAt: new Date() },
    });
  return { id, secretKey };
}

export async function getConfiguredWebhookEndpointId(): Promise<string | null> {
  if (config.nexhealth.webhookEndpointId) return config.nexhealth.webhookEndpointId;
  const row = await db.query.integrationTokens.findFirst({ where: eq(schema.integrationTokens.key, WEBHOOK_EP_KEY) }).catch(() => null);
  return row ? decrypt(row.tokenEnc) : null;
}

export async function subscribeClinicWebhook(clinic: Clinic): Promise<{ subscribed: boolean; endpointId?: string; reason?: string }> {
  if (!clinic.pmsSubdomain) throw new NexhealthError("Clinic NexHealth subdomain missing", { code: "UNCONFIGURED" });
  const endpointId = await getConfiguredWebhookEndpointId();
  if (!endpointId) {
    return {
      subscribed: false,
      reason: "NEXHEALTH_WEBHOOK_ENDPOINT_ID is not set yet. Register the webhook endpoint in NexHealth first.",
    };
  }
  await nexRequest("POST", `/webhook_endpoints/${encodeURIComponent(endpointId)}/webhook_subscriptions`, {
    clinicId: clinic.id,
    query: { subdomain: clinic.pmsSubdomain },
    body: { resource_type: "Appointment", event: "appointment_insertion", active: true },
  });
  // Also subscribe appointment_updated best-effort if allowed
  await nexRequest("POST", `/webhook_endpoints/${encodeURIComponent(endpointId)}/webhook_subscriptions`, {
    clinicId: clinic.id,
    query: { subdomain: clinic.pmsSubdomain },
    body: { resource_type: "Appointment", event: "appointment_updated", active: true },
  }).catch(() => {});

  await db.update(schema.clinics).set({ pmsWebhookSubscribedAt: new Date() }).where(eq(schema.clinics.id, clinic.id));
  return { subscribed: true, endpointId };
}

// ---------------- Live Slots, Patient Match & Appointments ----------------

function resolveMappedProviders(clinic: Clinic, providerId?: string | null): string[] {
  const map = clinic.pmsProviderMap ?? {};
  if (providerId) {
    const mapped = map[providerId];
    return mapped !== undefined && mapped !== null && String(mapped) !== "" ? [String(mapped)] : [];
  }
  const all = Object.values(map).map(String).filter(Boolean);
  if (all.length) return [...new Set(all)];
  return (clinic.pmsMasterCacheJson?.providers ?? []).map((p) => p.id).filter(Boolean);
}

export async function getNexAvailableSlots(
  clinic: Clinic,
  opts: { date?: string; fromDate?: string; days?: number; serviceId?: string | null; providerId?: string | null; callId?: string; limit?: number },
): Promise<{ slots: NexSlot[]; nearbySlots?: NexSlot[]; limitReached?: boolean }> {
  if (!clinic.pmsSubdomain || !clinic.pmsLocationId) {
    throw new NexhealthError("NexHealth clinic settings incomplete", { code: "UNCONFIGURED" });
  }

  // Cost control (doc): cap live slot API calls to max 2 per phone call
  if (opts.callId) {
    const claimed = await db
      .update(schema.calls)
      .set({ pmsSlotLookups: sql`${schema.calls.pmsSlotLookups} + 1` })
      .where(and(eq(schema.calls.id, opts.callId), lt(schema.calls.pmsSlotLookups, MAX_SLOT_LOOKUPS_PER_CALL)))
      .returning({ id: schema.calls.id });
    if (!claimed.length) {
      return { slots: [], limitReached: true };
    }
  }

  const tz = clinic.timezone;
  const startDate = opts.date ?? opts.fromDate ?? DateTime.now().setZone(tz).toISODate()!;
  // Fetch up to 7 days in one $0.10 call so if the requested day is full we already have nearby days
  const days = Math.min(Math.max(opts.days ?? 7, 1), 14);
  const pids = resolveMappedProviders(clinic, opts.providerId);
  const appointmentTypeId = opts.serviceId ? clinic.pmsServiceMap?.[opts.serviceId] : undefined;
  if (!pids.length && !appointmentTypeId) {
    throw new NexhealthError("Map at least one dentist or service in Settings -> Practice software", { code: "UNCONFIGURED" });
  }

  const json = await nexRequest<any>("GET", "/available_slots", {
    clinicId: clinic.id,
    timeoutMs: config.nexhealth.callTimeoutMs,
    maxRetries: 1,
    query: {
      subdomain: clinic.pmsSubdomain,
      start_date: startDate,
      days,
      "lids[]": [clinic.pmsLocationId],
      "pids[]": pids,
      appointment_type_id: appointmentTypeId,
    },
  });

  const service = opts.serviceId
    ? await db.query.services.findFirst({ where: eq(schema.services.id, opts.serviceId) })
    : null;
  const fallbackMin = service?.durationMin ?? clinic.slotMinutes;

  const localProviders = await db.query.providers.findMany({
    where: and(eq(schema.providers.clinicId, clinic.id), eq(schema.providers.active, true)),
  });
  const localById = new Map(localProviders.map((p) => [p.id, p]));
  const localByNex = new Map<string, (typeof localProviders)[number]>();
  for (const [ours, nexId] of Object.entries(clinic.pmsProviderMap ?? {})) {
    const p = localById.get(ours);
    if (p) localByNex.set(String(nexId), p);
  }
  const masterProvNames = new Map((clinic.pmsMasterCacheJson?.providers ?? []).map((p) => [p.id, p.name]));

  // Respect local manual provider blocks & in-flight PENDING_SYNC appointments so concurrent calls don't collide
  const rangeStart = DateTime.fromISO(startDate, { zone: tz }).startOf("day");
  const rangeEnd = rangeStart.plus({ days });
  const [blocks, pending] = await Promise.all([
    db.query.providerBlocks.findMany({
      where: and(
        eq(schema.providerBlocks.clinicId, clinic.id),
        lt(schema.providerBlocks.startAt, rangeEnd.toJSDate()),
        gte(schema.providerBlocks.endAt, rangeStart.toJSDate()),
      ),
    }),
    db.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinic.id),
        eq(schema.appointments.pmsSyncStatus, "PENDING_SYNC"),
        inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
        lt(schema.appointments.startAt, rangeEnd.toJSDate()),
        gte(schema.appointments.endAt, rangeStart.toJSDate()),
      ),
      columns: { startAt: true, endAt: true, providerId: true },
    }),
  ]);

  const earliest = DateTime.now().plus({ minutes: 30 });
  const dateMatches: NexSlot[] = [];
  const allMatches: NexSlot[] = [];
  const seen = new Set<string>();
  const dataArr: any[] = Array.isArray(json?.data) ? json.data : [];

  for (const block of dataArr) {
    const slotsArr: any[] = Array.isArray(block?.slots) ? block.slots : [];
    for (const s of slotsArr) {
      const startDt = DateTime.fromISO(String(s.time ?? s.start_time ?? ""), { setZone: true });
      if (!startDt.isValid || startDt < earliest) continue;
      const startLocal = startDt.setZone(tz);
      const localIso = startLocal.toISODate()!;

      // Respect clinic business hours if open windows are defined
      const wins = openWindows(clinic.businessHours, localIso, tz);
      const startJs = startDt.toUTC().toJSDate();
      const endDt = s.end_time ? DateTime.fromISO(String(s.end_time), { setZone: true }) : startDt.plus({ minutes: fallbackMin });
      if (!endDt.isValid) continue;
      const endJs = endDt.toUTC().toJSDate();
      if (wins.length && !wins.some(([ws, we]) => startLocal >= ws && endDt.setZone(tz) <= we)) continue;

      const nexProv = String(s.provider_id ?? block.pid ?? pids[0] ?? "");
      const mappedLocal = nexProv ? localByNex.get(nexProv) : undefined;
      const localProvId = mappedLocal?.id ?? null;

      const isBlocked = blocks.some(
        (b) => (b.providerId === null || b.providerId === localProvId) && b.startAt < endJs && startJs < b.endAt,
      );
      if (isBlocked) continue;

      const isPending = pending.some(
        (a) => (a.providerId === null || localProvId === null || a.providerId === localProvId) && a.startAt < endJs && startJs < a.endAt,
      );
      if (isPending) continue;

      const key = `${startJs.toISOString()}:${nexProv}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const slotObj: NexSlot = {
        startAt: startJs.toISOString(),
        endAt: endJs.toISOString(),
        label: speakable(startJs, tz),
        providerId: localProvId,
        providerName: mappedLocal?.name ?? (nexProv ? masterProvNames.get(nexProv) ?? null : null),
        nexProviderId: nexProv || undefined,
        nexOperatoryId: s.operatory_id ?? block.operatory_id ? String(s.operatory_id ?? block.operatory_id) : clinic.pmsOperatoryId ?? undefined,
      };
      allMatches.push(slotObj);
      if (!opts.date || localIso === opts.date) dateMatches.push(slotObj);
    }
  }

  dateMatches.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  allMatches.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  return {
    slots: opts.limit ? dateMatches.slice(0, opts.limit) : dateMatches,
    ...(opts.date ? { nearbySlots: allMatches.filter((s) => !dateMatches.includes(s)).slice(0, 6) } : {}),
  };
}

export async function findOrCreateNexPatient(clinic: Clinic, patient: Patient): Promise<string> {
  if (!clinic.pmsSubdomain || !clinic.pmsLocationId) {
    throw new NexhealthError("NexHealth clinic settings incomplete", { code: "UNCONFIGURED" });
  }
  if (patient.pmsPatientId) return patient.pmsPatientId;

  const digits = patient.phone.replace(/\D/g, "").slice(-10);
  const dob = decrypt(patient.dobEnc);
  const timeoutMs = config.nexhealth.callTimeoutMs;

  const pickCandidate = (list: any[]) => {
    if (!list.length) return undefined;
    let pool = list;
    if (dob) {
      const dobMatches = pool.filter((p) => (p.bio?.date_of_birth ?? p.date_of_birth) === dob);
      if (dobMatches.length === 1) return dobMatches[0];
      if (dobMatches.length > 1) pool = dobMatches;
    }
    if (patient.firstName) {
      const fnMatches = pool.filter((p) => sameName(p.first_name, patient.firstName));
      if (fnMatches.length === 1) return fnMatches[0];
      if (fnMatches.length > 1) {
        if (patient.lastName) {
          const ln = fnMatches.find((p) => sameName(p.last_name, patient.lastName));
          if (ln) return ln;
        }
        return fnMatches[0];
      }
      // Phone returned records belonging to other family members only — do NOT silently pick a different person!
      return undefined;
    }
    return pool.length === 1 ? pool[0] : undefined;
  };

  let matchedId: string | undefined;
  if (digits.length === 10) {
    const byPhone = await nexRequest<any>("GET", "/patients", {
      clinicId: clinic.id,
      timeoutMs,
      maxRetries: 1,
      query: { subdomain: clinic.pmsSubdomain, location_id: clinic.pmsLocationId, phone_number: digits, per_page: 10 },
    });
    const list: any[] = Array.isArray(byPhone?.data?.patients) ? byPhone.data.patients : Array.isArray(byPhone?.data) ? byPhone.data : [];
    const hit = pickCandidate(list);
    if (hit?.id) matchedId = String(hit.id);
  }

  // Fallback lookup by name + DOB (doc Test Case #2)
  if (!matchedId && patient.firstName && dob) {
    const fullName = [patient.firstName, patient.lastName].filter(Boolean).join(" ").trim();
    const byNameDob = await nexRequest<any>("GET", "/patients", {
      clinicId: clinic.id,
      timeoutMs,
      maxRetries: 1,
      query: { subdomain: clinic.pmsSubdomain, location_id: clinic.pmsLocationId, name: fullName, date_of_birth: dob, per_page: 10 },
    });
    const list: any[] = Array.isArray(byNameDob?.data?.patients) ? byNameDob.data.patients : Array.isArray(byNameDob?.data) ? byNameDob.data : [];
    const hit = pickCandidate(list);
    if (hit?.id) matchedId = String(hit.id);
  }

  if (!matchedId) {
    const firstProv = resolveMappedProviders(clinic, null)[0];
    const postNexPatient = (email?: string) =>
      nexRequest<any>("POST", "/patients", {
        clinicId: clinic.id,
        timeoutMs,
        maxRetries: 1,
        query: { subdomain: clinic.pmsSubdomain, location_id: clinic.pmsLocationId },
        body: {
          provider: firstProv ? { provider_id: idValue(firstProv) } : {},
          patient: {
            first_name: patient.firstName || "Patient",
            last_name: patient.lastName || "Unknown",
            ...(email ? { email } : {}),
            bio: {
              ...(dob ? { date_of_birth: dob } : {}),
              ...(digits ? { phone_number: digits } : {}),
            },
          },
        },
      });
    let created: any;
    try {
      created = await postNexPatient(patient.email || undefined);
    } catch (e) {
      // Some NexHealth practices require patient[email]; supply a non-routable placeholder only to NexHealth on 400/422 email error
      if (e instanceof NexhealthError && (e.status === 400 || e.status === 422) && /email/i.test(e.message) && !patient.email) {
        const fallback = config.nexhealth.fallbackEmail || `noemail+${digits || patient.id.slice(-10)}@${config.nexhealth.fallbackEmailDomain}`;
        created = await postNexPatient(fallback);
      } else {
        throw e;
      }
    }
    const u = created?.data?.user ?? created?.data?.patient ?? created?.data ?? {};
    if (!u.id) throw new NexhealthError("NexHealth POST /patients did not return patient id", { code: "UPSTREAM" });
    matchedId = String(u.id);
  }

  await db.update(schema.patients).set({ pmsPatientId: matchedId }).where(eq(schema.patients.id, patient.id));
  return matchedId;
}

export async function pushNexhealthAppointment(
  clinic: Clinic,
  appt: Appointment & { service?: { name: string } | null },
  patient: Patient,
  opts?: { nexProviderId?: string; nexOperatoryId?: string },
): Promise<{ id: string; foreignId: string | null }> {
  if (!clinic.pmsSubdomain || !clinic.pmsLocationId) {
    throw new NexhealthError("NexHealth clinic settings incomplete", { code: "UNCONFIGURED" });
  }
  const nexPatientId = await findOrCreateNexPatient(clinic, patient);
  const nexProviderId =
    opts?.nexProviderId ||
    (appt.providerId ? clinic.pmsProviderMap?.[appt.providerId] : undefined)?.toString() ||
    resolveMappedProviders(clinic, null)[0];
  if (!nexProviderId) {
    throw new NexhealthError("Map at least one dentist in Settings -> Practice software", { code: "UNCONFIGURED" });
  }
  const nexOperatoryId = opts?.nexOperatoryId || clinic.pmsOperatoryId || (clinic.pmsOperatoryNum ? String(clinic.pmsOperatoryNum) : undefined);
  const nexTypeId = appt.serviceId ? clinic.pmsServiceMap?.[appt.serviceId] : undefined;

  const noteText = `Booked by AI receptionist${appt.service?.name ? ` - ${appt.service.name}` : ""}`.slice(0, 128);
  const created = await nexRequest<any>("POST", "/appointments", {
    clinicId: clinic.id,
    timeoutMs: Math.max(config.nexhealth.callTimeoutMs, 6_000),
    maxRetries: 0, // Never blindly retry POST /appointments to avoid duplicates
    query: { subdomain: clinic.pmsSubdomain, location_id: clinic.pmsLocationId, notify_patient: false },
    body: {
      appt: {
        patient_id: idValue(nexPatientId),
        provider_id: idValue(nexProviderId),
        ...(nexOperatoryId ? { operatory_id: idValue(nexOperatoryId) } : {}),
        ...(nexTypeId ? { appointment_type_id: idValue(nexTypeId) } : {}),
        start_time: appt.startAt.toISOString(),
        end_time: appt.endAt.toISOString(),
        is_new_patient: patient.isNew,
        note: noteText,
      },
    },
  });

  const a = created?.data?.appt ?? created?.data?.appointment ?? created?.data ?? {};
  const nexId = a.id ? String(a.id) : "";
  if (!nexId) throw new NexhealthError("NexHealth did not return appointment id", { code: "UPSTREAM" });
  const foreignId = a.foreign_id ? String(a.foreign_id) : null;
  const syncStatus = foreignId ? "CONFIRMED" : "PENDING_SYNC";

  await db
    .update(schema.appointments)
    .set({
      pmsAppointmentId: nexId,
      pmsForeignId: foreignId,
      pmsSyncStatus: syncStatus,
      pmsSyncedAt: foreignId ? new Date() : null,
      pmsError: null,
      ...(foreignId && appt.status === "BOOKED" ? { status: "CONFIRMED", confirmedAt: new Date() } : {}),
    })
    .where(eq(schema.appointments.id, appt.id));

  return { id: nexId, foreignId };
}

export async function cancelNexhealthAppointment(clinic: Clinic, pmsAppointmentId: string): Promise<void> {
  if (!clinic.pmsSubdomain || !clinic.pmsLocationId) return;
  await nexRequest("PATCH", `/appointments/${encodeURIComponent(pmsAppointmentId)}`, {
    clinicId: clinic.id,
    query: { subdomain: clinic.pmsSubdomain, location_id: clinic.pmsLocationId },
    body: { appt: { cancelled: true } },
    maxRetries: 1,
  });
}

// ---------------- Webhook Processing & Confirmation ----------------

async function sendConfirmedBookingSmsOnce(clinic: Clinic, appt: Appointment): Promise<void> {
  if (!clinic.smsEnabled) return;
  // Atomic claim so webhook + 15-min safety-net can NEVER send duplicate confirmation SMS
  const [claimed] = await db
    .update(schema.appointments)
    .set({ confirmationSmsSentAt: new Date() })
    .where(and(eq(schema.appointments.id, appt.id), isNull(schema.appointments.confirmationSmsSentAt)))
    .returning();
  if (!claimed) return;

  const patient = await db.query.patients.findFirst({ where: eq(schema.patients.id, appt.patientId) });
  if (!patient) return;
  const r = await sendSms(clinic, patient, await bookedText(clinic, patient, claimed), "BOOKED", { appointmentId: claimed.id });
  if (!r.sent && r.reason === "Provider error") {
    // Allow retry if SMS failed due to transient provider error (not consent opt-out)
    await db.update(schema.appointments).set({ confirmationSmsSentAt: null }).where(eq(schema.appointments.id, appt.id));
  }
}

export async function confirmNexhealthAppointment(clinic: Clinic, appt: Appointment, foreignId: string | null): Promise<void> {
  const [updated] = await db
    .update(schema.appointments)
    .set({
      pmsSyncStatus: "CONFIRMED",
      pmsForeignId: foreignId ?? appt.pmsForeignId,
      pmsSyncedAt: new Date(),
      pmsError: null,
      status: appt.status === "BOOKED" ? "CONFIRMED" : appt.status,
      confirmedAt: appt.confirmedAt ?? new Date(),
    })
    .where(eq(schema.appointments.id, appt.id))
    .returning();
  if (updated) await sendConfirmedBookingSmsOnce(clinic, updated);
}

export async function failNexhealthAppointment(clinic: Clinic, appt: Appointment, status: "FAILED" | "TIMED_OUT", reason: string): Promise<void> {
  const [updated] = await db
    .update(schema.appointments)
    .set({
      pmsSyncStatus: status,
      pmsError: scrub(reason).slice(0, 300),
    })
    .where(eq(schema.appointments.id, appt.id))
    .returning();

  // Notify front desk without PHI so staff confirms/adds booking manually in PMS
  await notifyClinic(
    clinic.id,
    "PMS_SYNC_FAILED",
    "Booking needs manual PMS entry",
    "An AI appointment could not sync to your practice software. Open Appointments to book it manually and confirm with the patient.",
    `/appointments/${appt.id}`,
  ).catch(() => {});

  // Let patient know via text (only once, if consented & SMS enabled, without claiming confirmed!)
  if (updated && clinic.smsEnabled) {
    const [smsClaimed] = await db
      .update(schema.appointments)
      .set({ confirmationSmsSentAt: new Date() })
      .where(and(eq(schema.appointments.id, appt.id), isNull(schema.appointments.confirmationSmsSentAt)))
      .returning();
    if (smsClaimed) {
      const patient = await db.query.patients.findFirst({ where: eq(schema.patients.id, appt.patientId) });
      if (patient) {
        await sendSms(
          clinic,
          patient,
          `${clinic.name}: we received your appointment request for ${speakable(appt.startAt, clinic.timezone)}. Our front desk will confirm your time shortly.`,
          "BOOKED",
          { appointmentId: appt.id },
        ).catch(() => {});
      }
    }
  }

  await audit(null, { action: "NEXHEALTH_SYNC_FAILED", entity: "appointment", entityId: appt.id, clinicId: clinic.id, meta: { status } }, "nexhealth");
  void alert(`nexhealth-fail-${clinic.id}`, `NexHealth sync ${status} for clinic ${clinic.id}, appointment ${appt.id}`, 5);
}

export async function processNexhealthWebhookEvent(eventId: string): Promise<void> {
  const row = await db.query.pmsWebhookEvents.findFirst({ where: eq(schema.pmsWebhookEvents.id, eventId) });
  if (!row || row.status === "PROCESSED" || row.status === "IGNORED") return;

  try {
    const body = row.payloadJson as any;
    const event = row.eventName;
    const apptData = body?.data?.appointment ?? body?.data?.appt ?? body?.data ?? {};
    const externalId = row.externalId || (apptData?.id ? String(apptData.id) : "");

    if (!externalId) {
      await db.update(schema.pmsWebhookEvents).set({ status: "IGNORED", processedAt: new Date() }).where(eq(schema.pmsWebhookEvents.id, eventId));
      return;
    }

    // Scope by NexHealth subdomain so two clinics sharing the same integer pmsAppointmentId never collide
    let clinicFilterIds: string[] | null = null;
    if (row.subdomain) {
      const subClinics = await db.query.clinics.findMany({
        where: eq(schema.clinics.pmsSubdomain, row.subdomain),
        columns: { id: true },
      });
      if (!subClinics.length) {
        await db.update(schema.pmsWebhookEvents).set({ status: "IGNORED", processedAt: new Date() }).where(eq(schema.pmsWebhookEvents.id, eventId));
        return;
      }
      clinicFilterIds = subClinics.map((c) => c.id);
    }
    const appt = await db.query.appointments.findFirst({
      where: clinicFilterIds
        ? and(eq(schema.appointments.pmsAppointmentId, externalId), inArray(schema.appointments.clinicId, clinicFilterIds))
        : eq(schema.appointments.pmsAppointmentId, externalId),
      orderBy: [desc(schema.appointments.createdAt)],
    });
    if (!appt) {
      // Event may belong to manual/unrelated PMS activity or race slightly on commit: wait until safety-net/retry if < 30s old
      const ageMs = Date.now() - row.createdAt.getTime();
      if (ageMs < 30_000 && row.attempts < 3) {
        await db.update(schema.pmsWebhookEvents).set({ attempts: row.attempts + 1 }).where(eq(schema.pmsWebhookEvents.id, eventId));
        return;
      }
      await db.update(schema.pmsWebhookEvents).set({ status: "IGNORED", processedAt: new Date() }).where(eq(schema.pmsWebhookEvents.id, eventId));
      return;
    }

    const clinic = await db.query.clinics.findFirst({ where: eq(schema.clinics.id, appt.clinicId) });
    if (!clinic) {
      await db.update(schema.pmsWebhookEvents).set({ status: "IGNORED", processedAt: new Date() }).where(eq(schema.pmsWebhookEvents.id, eventId));
      return;
    }

    await logPmsCall({ clinicId: clinic.id, kind: "WEBHOOK", endpoint: `/webhooks/nexhealth:${event}`, statusCode: 200, ok: true, costCents: 5 });

    const foreignId = apptData?.foreign_id ? String(apptData.foreign_id) : null;
    if (event.endsWith(".complete") || foreignId) {
      await confirmNexhealthAppointment(clinic, appt, foreignId);
    } else if (event.endsWith(".failed") || event.endsWith(".timed_out")) {
      const failStatus = event.endsWith(".timed_out") ? "TIMED_OUT" : "FAILED";
      await failNexhealthAppointment(clinic, appt, failStatus, `Webhook reported ${event}`);
    } else if (event === "appointment_updated" && apptData?.cancelled === true && appt.status !== "CANCELLED") {
      await db.update(schema.appointments).set({ status: "CANCELLED", statusChangedAt: new Date(), pmsSyncedAt: new Date() }).where(eq(schema.appointments.id, appt.id));
      await cancelOpenTasks(appt.id);
    }

    await db.update(schema.pmsWebhookEvents).set({ status: "PROCESSED", processedAt: new Date(), lastError: null }).where(eq(schema.pmsWebhookEvents.id, eventId));
  } catch (e) {
    await db
      .update(schema.pmsWebhookEvents)
      .set({
        attempts: row.attempts + 1,
        status: row.attempts + 1 >= 5 ? "FAILED" : "PENDING",
        lastError: scrub((e as Error).message).slice(0, 300),
      })
      .where(eq(schema.pmsWebhookEvents.id, eventId));
  }
}

// ---------------- Background Jobs (Webhook Retry + 15-min Safety-Net + Nightly Cache) ----------------

export async function retryPendingNexhealthWebhooks(): Promise<void> {
  const pendingEvents = await db.query.pmsWebhookEvents.findMany({
    where: and(eq(schema.pmsWebhookEvents.provider, "NEXHEALTH"), eq(schema.pmsWebhookEvents.status, "PENDING"), lt(schema.pmsWebhookEvents.attempts, 5)),
    limit: 50,
  });
  for (const ev of pendingEvents) {
    await processNexhealthWebhookEvent(ev.id);
  }
}

export async function runNexhealthMaintenance(): Promise<void> {
  if (!isNexhealthConfigured()) return;

  await retryPendingNexhealthWebhooks();

  // 2. 15-minute safety net for PENDING_SYNC appointments where webhook never arrived
  const cutoff15m = new Date(Date.now() - 15 * 60_000);
  const cutoff24h = new Date(Date.now() - 24 * 3600_000);
  const staleAppts = await db.query.appointments.findMany({
    where: and(
      eq(schema.appointments.pmsSyncStatus, "PENDING_SYNC"),
      isNotNull(schema.appointments.pmsAppointmentId),
      lt(schema.appointments.createdAt, cutoff15m),
      gte(schema.appointments.createdAt, cutoff24h),
      inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
    ),
    limit: 30,
  });

  for (const appt of staleAppts) {
    const clinic = await db.query.clinics.findFirst({ where: eq(schema.clinics.id, appt.clinicId) });
    if (!clinic || !clinic.pmsSubdomain || !clinic.pmsLocationId) continue;
    try {
      const json = await nexRequest<any>("GET", `/appointments/${encodeURIComponent(appt.pmsAppointmentId!)}`, {
        clinicId: clinic.id,
        query: { subdomain: clinic.pmsSubdomain, location_id: clinic.pmsLocationId },
      });
      const d = json?.data?.appt ?? json?.data?.appointment ?? json?.data ?? {};
      if (d?.foreign_id) {
        await confirmNexhealthAppointment(clinic, appt, String(d.foreign_id));
      } else if (Date.now() - appt.createdAt.getTime() > 20 * 60_000) {
        await failNexhealthAppointment(clinic, appt, "TIMED_OUT", "No PMS foreign_id confirmation after 20 minutes");
      }
    } catch (e) {
      await db
        .update(schema.appointments)
        .set({ pmsError: scrub((e as Error).message).slice(0, 300) })
        .where(eq(schema.appointments.id, appt.id));
    }
  }

  // 3. Nightly master data cache refresh (once per clinic local day after 2 AM)
  const nexClinics = await db.query.clinics.findMany({
    where: and(eq(schema.clinics.active, true), eq(schema.clinics.pmsType, "NEXHEALTH")),
  });
  for (const c of nexClinics) {
    if (!c.pmsSubdomain || !c.pmsLocationId || !features(c).pmsSync) continue;
    const nowLocal = DateTime.now().setZone(c.timezone);
    if (nowLocal.hour < 2) continue;
    const lastLocalDate = c.pmsMasterCacheJson?.refreshedAt
      ? DateTime.fromISO(c.pmsMasterCacheJson.refreshedAt).setZone(c.timezone).toISODate()
      : null;
    if (lastLocalDate === nowLocal.toISODate()) continue;
    await fetchMasterData(c.id, c.pmsSubdomain, c.pmsLocationId).catch((e) => {
      void db.update(schema.clinics).set({ pmsSyncError: scrub((e as Error).message).slice(0, 300) }).where(eq(schema.clinics.id, c.id));
    });
  }
}

export async function monthlyNexhealthUsage(clinicId: string, timezone: string) {
  const start = DateTime.now().setZone(timezone).startOf("month").toJSDate();
  const [agg] = await db
    .select({
      apiCalls: sql<number>`count(*) filter (where ${schema.pmsCallLogs.kind} = 'API_CALL')::int`,
      webhooks: sql<number>`count(*) filter (where ${schema.pmsCallLogs.kind} = 'WEBHOOK')::int`,
      failedCalls: sql<number>`count(*) filter (where not ${schema.pmsCallLogs.ok})::int`,
      costCents: sql<number>`coalesce(sum(${schema.pmsCallLogs.costCents}), 0)::int`,
    })
    .from(schema.pmsCallLogs)
    .where(and(eq(schema.pmsCallLogs.clinicId, clinicId), gte(schema.pmsCallLogs.createdAt, start)));
  return agg ?? { apiCalls: 0, webhooks: 0, failedCalls: 0, costCents: 0 };
}
