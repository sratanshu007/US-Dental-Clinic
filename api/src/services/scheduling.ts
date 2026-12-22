import { and, desc, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { db, schema } from "../db";
import type { Appointment, Clinic, Patient } from "../db/schema";
import { encrypt } from "../lib/crypto";
import { badRequest, HttpError, notFound } from "../lib/http";
import { dobHash, hashesEqual, type InboundCallerHint, normalizeDob, sameName, selectInboundCallerHint } from "../lib/identity";
import { normalizeE164, normalizeUsPhone } from "../lib/phone";
import { nextCallingTime, openWindows, speakable } from "../lib/time";
import { notifyClinic } from "./notify";
import { sendSms } from "./sms";
import { bookedText } from "./smsText";
import { queueNexhealthCancel, queuePmsPush } from "./pmsQueue";
import { features } from "./plans";
import { getNexAvailableSlots, isLiveNexhealthClinic, NexhealthError, pushNexhealthAppointment } from "./nexhealth";
import { scrub } from "../lib/alerts";
import { cancelOpenTasks } from "./tasks";

/** Statuses that occupy a slot on the calendar. */
export const ACTIVE_STATUSES = ["BOOKED", "CONFIRMED", "SHOWED"] as const;

export interface Slot {
  startAt: string; // ISO (UTC)
  endAt: string;
  label: string; // "Tuesday, March 3 at 2:30 PM" in clinic time
  providerId: string | null;
  providerName: string | null;
  nexProviderId?: string;
  nexOperatoryId?: string;
}

/** db or a transaction: queries inside a booking transaction must use the same connection (no pool deadlock). */
export type Q = Pick<typeof db, "query" | "insert" | "update" | "delete" | "select" | "execute">;

export async function getClinic(clinicId: string, q: Q = db): Promise<Clinic> {
  const c = await q.query.clinics.findFirst({ where: eq(schema.clinics.id, clinicId) });
  if (!c) throw notFound("Clinic not found");
  return c;
}

async function serviceDuration(clinic: Clinic, serviceId?: string | null, q: Q = db): Promise<number> {
  if (!serviceId) return clinic.slotMinutes;
  const s = await q.query.services.findFirst({
    where: and(eq(schema.services.id, serviceId), eq(schema.services.clinicId, clinic.id)),
  });
  if (!s) throw badRequest("Unknown service");
  return s.durationMin;
}

const overlaps = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) => aStart < bEnd && bStart < aEnd;

/** Free slots for one local date. With providers: a slot is free if any (or the chosen) provider is free. */
export async function getAvailability(opts: {
  clinicId: string;
  date: string; // YYYY-MM-DD in clinic time
  serviceId?: string | null;
  providerId?: string | null;
  excludeAppointmentId?: string;
  callId?: string;
  skipLivePms?: boolean;
}, q: Q = db): Promise<Slot[]> {
  const clinic = await getClinic(opts.clinicId, q);
  if (q === db && !opts.skipLivePms && isLiveNexhealthClinic(clinic)) {
    const r = await getNexAvailableSlots(clinic, {
      date: opts.date, days: 7, serviceId: opts.serviceId, providerId: opts.providerId, callId: opts.callId,
    });
    return r.slots;
  }
  const tz = clinic.timezone;
  const duration = await serviceDuration(clinic, opts.serviceId, q);
  const windows = openWindows(clinic.businessHours, opts.date, tz);
  if (!windows.length) return [];

  const dayStart = DateTime.fromISO(opts.date, { zone: tz }).startOf("day");
  const dayEnd = dayStart.plus({ days: 1 });

  let providers = await q.query.providers.findMany({
    where: and(eq(schema.providers.clinicId, clinic.id), eq(schema.providers.active, true)),
  });
  if (opts.providerId) providers = providers.filter((p) => p.id === opts.providerId);
  if (opts.providerId && !providers.length) throw badRequest("Unknown provider");

  const booked = (
    await q.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinic.id),
        inArray(schema.appointments.status, [...ACTIVE_STATUSES]),
        lt(schema.appointments.startAt, dayEnd.toJSDate()),
        gte(schema.appointments.endAt, dayStart.toJSDate()),
      ),
    })
  ).filter((a) => a.id !== opts.excludeAppointmentId)
    .map((a) => ({ id: a.id, providerId: a.providerId, startAt: a.startAt, endAt: a.endAt }));

  // Busy times from the clinic's practice software (Open Dental) + manual provider blocks.
  const [pmsBusy, manualBlocks] = await Promise.all([
    q.query.pmsBusyBlocks.findMany({
      where: and(
        eq(schema.pmsBusyBlocks.clinicId, clinic.id),
        lt(schema.pmsBusyBlocks.startAt, dayEnd.toJSDate()),
        gte(schema.pmsBusyBlocks.endAt, dayStart.toJSDate()),
      ),
    }),
    q.query.providerBlocks.findMany({
      where: and(
        eq(schema.providerBlocks.clinicId, clinic.id),
        lt(schema.providerBlocks.startAt, dayEnd.toJSDate()),
        gte(schema.providerBlocks.endAt, dayStart.toJSDate()),
      ),
    }),
  ]);
  for (const b of manualBlocks) {
    booked.push({ id: `block:${b.id}`, providerId: b.providerId, startAt: b.startAt, endAt: b.endAt });
  }
  const isBlocked = (start: Date, end: Date) => {
    if (manualBlocks.some((b) => b.providerId === null && overlaps(start, end, b.startAt, b.endAt))) return true;
    if (opts.providerId) return manualBlocks.some((b) => b.providerId === opts.providerId && overlaps(start, end, b.startAt, b.endAt));
    return providers.length > 0 && providers.every((p) => manualBlocks.some((b) => b.providerId === p.id && overlaps(start, end, b.startAt, b.endAt)));
  };
  // Our own bookings that were pushed to the PMS come back as busy blocks; don't count them twice.
  const pushed = new Set((await q.query.appointments.findMany({
    where: and(eq(schema.appointments.clinicId, clinic.id), lt(schema.appointments.startAt, dayEnd.toJSDate()), gte(schema.appointments.endAt, dayStart.toJSDate())),
    columns: { pmsAptNum: true, id: true },
  })).filter((a) => a.pmsAptNum !== null && a.id !== opts.excludeAppointmentId).map((a) => a.pmsAptNum));
  const excludedAptNum = opts.excludeAppointmentId
    ? (await q.query.appointments.findFirst({ where: eq(schema.appointments.id, opts.excludeAppointmentId), columns: { pmsAptNum: true } }))?.pmsAptNum ?? null
    : null;
  for (const b of pmsBusy) {
    if (pushed.has(b.pmsAptNum) || b.pmsAptNum === excludedAptNum) continue;
    booked.push({ id: `pms:${b.pmsAptNum}`, providerId: b.providerId, startAt: b.startAt, endAt: b.endAt });
  }
  const clashes = (providerId: string | null, start: Date, end: Date) =>
    booked.some((a) => (a.providerId === null || providerId === null || a.providerId === providerId) && overlaps(start, end, a.startAt, a.endAt));

  const earliest = DateTime.now().plus({ minutes: 30 }); // don't offer slots starting in < 30 min
  const slots: Slot[] = [];

  // Slot Management: per-date — if the clinic has managed slots on THIS date, use them; otherwise fall back to business hours (S-5)
  const daySlots = await q.query.clinicSlots.findMany({
    where: and(eq(schema.clinicSlots.clinicId, clinic.id), eq(schema.clinicSlots.date, opts.date)),
  });

  if (daySlots.length > 0) {
    daySlots.sort((a, b) => a.time.localeCompare(b.time));
    for (const cs of daySlots) {
      if (!cs.isOpen || cs.capacity <= 0) continue;
      const s = DateTime.fromISO(`${opts.date}T${cs.time}`, { zone: tz });
      if (!s.isValid || s < earliest) continue;
      const start = s.toJSDate();
      const end = s.plus({ minutes: duration }).toJSDate();
      if (isBlocked(start, end)) continue;
      const takenCount = booked.filter((a) => overlaps(start, end, a.startAt, a.endAt)).length;
      if (takenCount >= cs.capacity) continue;

      const freeProvider = providers.length
        ? providers.find((p) => !booked.some((a) => (a.providerId === p.id || a.providerId === null) && overlaps(start, end, a.startAt, a.endAt))) ??
        providers[takenCount % providers.length]
        : null;
      slots.push({
        startAt: start.toISOString(),
        endAt: end.toISOString(),
        label: speakable(start, tz),
        providerId: freeProvider?.id ?? null,
        providerName: freeProvider?.name ?? null,
      });
    }
    return slots;
  }

  for (const [wStart, wEnd] of windows) {
    for (let s = wStart; s.plus({ minutes: duration }) <= wEnd; s = s.plus({ minutes: clinic.slotMinutes })) {
      if (s < earliest) continue;
      const start = s.toJSDate();
      const end = s.plus({ minutes: duration }).toJSDate();
      if (isBlocked(start, end)) continue;

      if (providers.length === 0) {
        // No providers configured: one appointment at a time.
        if (!clashes(null, start, end)) {
          slots.push({ startAt: start.toISOString(), endAt: end.toISOString(), label: speakable(start, tz), providerId: null, providerName: null });
        }
        continue;
      }
      const free = providers.find(
        (p) => !booked.some((a) => (a.providerId === p.id || a.providerId === null) && overlaps(start, end, a.startAt, a.endAt)),
      );
      if (free) {
        slots.push({ startAt: start.toISOString(), endAt: end.toISOString(), label: speakable(start, tz), providerId: free.id, providerName: free.name });
      }
    }
  }
  return slots;
}

/** First few free slots from a date onward — what the AI offers callers. */
export async function findNextSlots(opts: {
  clinicId: string;
  fromDate?: string;
  days?: number;
  serviceId?: string | null;
  providerId?: string | null;
  partOfDay?: "morning" | "afternoon" | "evening" | "any";
  limit?: number;
  excludeAppointmentId?: string;
  callId?: string;
}): Promise<Slot[]> {
  const clinic = await getClinic(opts.clinicId);
  if (isLiveNexhealthClinic(clinic)) {
    const tz = clinic.timezone;
    const pod = opts.partOfDay ?? "any";
    const r = await getNexAvailableSlots(clinic, {
      fromDate: opts.fromDate, days: opts.days ?? 7, serviceId: opts.serviceId, providerId: opts.providerId, callId: opts.callId,
    });
    const filtered = pod === "any" ? r.slots : r.slots.filter((s) => {
      const h = DateTime.fromISO(s.startAt).setZone(tz).hour;
      return pod === "morning" ? h < 12 : pod === "afternoon" ? h >= 12 && h < 17 : h >= 17;
    });
    return filtered.slice(0, opts.limit ?? 6);
  }
  const tz = clinic.timezone;
  const limit = opts.limit ?? 6;
  const totalDays = opts.days ?? 14;
  const startDay = opts.fromDate ? DateTime.fromISO(opts.fromDate, { zone: tz }).startOf("day") : DateTime.now().setZone(tz).startOf("day");
  const endDay = startDay.plus({ days: totalDays });
  const dateList = Array.from({ length: totalDays }, (_, i) => startDay.plus({ days: i }).toISODate()!);

  const [duration, allProviders, allAppts, allPmsBusy, allManagedSlots, allManualBlocks] = await Promise.all([
    serviceDuration(clinic, opts.serviceId),
    db.query.providers.findMany({ where: and(eq(schema.providers.clinicId, clinic.id), eq(schema.providers.active, true)) }),
    db.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinic.id),
        lt(schema.appointments.startAt, endDay.toJSDate()),
        gte(schema.appointments.endAt, startDay.toJSDate()),
      ),
      columns: { id: true, providerId: true, startAt: true, endAt: true, pmsAptNum: true, status: true },
    }),
    db.query.pmsBusyBlocks.findMany({
      where: and(
        eq(schema.pmsBusyBlocks.clinicId, clinic.id),
        lt(schema.pmsBusyBlocks.startAt, endDay.toJSDate()),
        gte(schema.pmsBusyBlocks.endAt, startDay.toJSDate()),
      ),
    }),
    db.query.clinicSlots.findMany({
      where: and(eq(schema.clinicSlots.clinicId, clinic.id), inArray(schema.clinicSlots.date, dateList)),
    }),
    db.query.providerBlocks.findMany({
      where: and(
        eq(schema.providerBlocks.clinicId, clinic.id),
        lt(schema.providerBlocks.startAt, endDay.toJSDate()),
        gte(schema.providerBlocks.endAt, startDay.toJSDate()),
      ),
    }),
  ]);

  let providers = allProviders;
  if (opts.providerId) providers = providers.filter((p) => p.id === opts.providerId);
  if (opts.providerId && !providers.length) throw badRequest("Unknown provider");

  const activeSet = new Set<string>(ACTIVE_STATUSES);
  const booked = allAppts
    .filter((a) => a.id !== opts.excludeAppointmentId && activeSet.has(a.status))
    .map((a) => ({ id: a.id, providerId: a.providerId, startAt: a.startAt, endAt: a.endAt }));
  const pushed = new Set(allAppts.filter((a) => a.pmsAptNum !== null && a.id !== opts.excludeAppointmentId).map((a) => a.pmsAptNum));
  const excludedAptNum = opts.excludeAppointmentId
    ? allAppts.find((a) => a.id === opts.excludeAppointmentId)?.pmsAptNum ?? null
    : null;
  for (const b of allPmsBusy) {
    if (pushed.has(b.pmsAptNum) || b.pmsAptNum === excludedAptNum) continue;
    booked.push({ id: `pms:${b.pmsAptNum}`, providerId: b.providerId, startAt: b.startAt, endAt: b.endAt });
  }
  for (const b of allManualBlocks) {
    booked.push({ id: `block:${b.id}`, providerId: b.providerId, startAt: b.startAt, endAt: b.endAt });
  }
  const isBlockedWin = (start: Date, end: Date) => {
    if (allManualBlocks.some((b) => b.providerId === null && overlaps(start, end, b.startAt, b.endAt))) return true;
    if (opts.providerId) return allManualBlocks.some((b) => b.providerId === opts.providerId && overlaps(start, end, b.startAt, b.endAt));
    return providers.length > 0 && providers.every((p) => allManualBlocks.some((b) => b.providerId === p.id && overlaps(start, end, b.startAt, b.endAt)));
  };

  const slotsByDate = new Map<string, typeof allManagedSlots>();
  for (const cs of allManagedSlots) {
    const arr = slotsByDate.get(cs.date) ?? [];
    arr.push(cs);
    slotsByDate.set(cs.date, arr);
  }

  const earliest = DateTime.now().plus({ minutes: 30 });
  const pod = opts.partOfDay ?? "any";
  const matchesPod = (hour: number) =>
    pod === "any" || (pod === "morning" && hour < 12) || (pod === "afternoon" && hour >= 12 && hour < 17) || (pod === "evening" && hour >= 17);

  const perDaySlots: Slot[][] = [];
  for (const iso of dateList) {
    const windows = openWindows(clinic.businessHours, iso, tz);
    const dayManaged = slotsByDate.get(iso) ?? [];
    if (!dayManaged.length && !windows.length) continue;
    const dayFree: Slot[] = [];
    if (dayManaged.length > 0) {
      dayManaged.sort((a, b) => a.time.localeCompare(b.time));
      for (const cs of dayManaged) {
        if (!cs.isOpen || cs.capacity <= 0) continue;
        const s = DateTime.fromISO(`${iso}T${cs.time}`, { zone: tz });
        if (!s.isValid || s < earliest || !matchesPod(s.hour)) continue;
        const start = s.toJSDate();
        const end = s.plus({ minutes: duration }).toJSDate();
        if (isBlockedWin(start, end)) continue;
        const rel = opts.providerId
          ? booked.filter((a) => (a.providerId === opts.providerId || a.providerId === null) && overlaps(start, end, a.startAt, a.endAt))
          : booked.filter((a) => overlaps(start, end, a.startAt, a.endAt));
        if (rel.length >= cs.capacity) continue;
        const freeProvider = providers.length
          ? providers.find((p) => !booked.some((a) => (a.providerId === p.id || a.providerId === null) && overlaps(start, end, a.startAt, a.endAt))) ??
          providers[rel.length % providers.length]
          : null;
        dayFree.push({ startAt: start.toISOString(), endAt: end.toISOString(), label: speakable(start, tz), providerId: freeProvider?.id ?? null, providerName: freeProvider?.name ?? null });
      }
    } else {
      for (const [wStart, wEnd] of windows) {
        for (let s = wStart; s.plus({ minutes: duration }) <= wEnd; s = s.plus({ minutes: clinic.slotMinutes })) {
          if (s < earliest || !matchesPod(s.hour)) continue;
          const start = s.toJSDate();
          const end = s.plus({ minutes: duration }).toJSDate();
          if (isBlockedWin(start, end)) continue;
          if (!providers.length) {
            if (!booked.some((a) => overlaps(start, end, a.startAt, a.endAt))) {
              dayFree.push({ startAt: start.toISOString(), endAt: end.toISOString(), label: speakable(start, tz), providerId: null, providerName: null });
            }
          } else {
            const free = providers.find((p) => !booked.some((a) => (a.providerId === p.id || a.providerId === null) && overlaps(start, end, a.startAt, a.endAt)));
            if (free) {
              dayFree.push({ startAt: start.toISOString(), endAt: end.toISOString(), label: speakable(start, tz), providerId: free.id, providerName: free.name });
            }
          }
        }
      }
    }
    if (dayFree.length) perDaySlots.push(dayFree);
  }

  // Prioritize today's/soonest day's slots first so all of today's live slots appear before jumping days
  const out: Slot[] = [];
  for (const day of perDaySlots) {
    for (const s of day) {
      if (out.length >= limit) break;
      out.push(s);
    }
    if (out.length >= limit) break;
  }
  return out;
}

export type PatientLookup =
  | { kind: "match"; patient: Patient }
  | { kind: "ambiguous"; candidates: Patient[] }
  | { kind: "none" };

export type PatientData = Partial<Pick<Patient, "firstName" | "lastName" | "email" | "smsConsent" | "callConsent">> & {
  dateOfBirth?: string;
  insurance?: string;
  consentSource?: string;
};

export async function findPatientForPhone(
  clinicId: string,
  phone: string,
  opts: { firstName?: string; lastName?: string; dobHash?: string | null } = {},
  q: Q = db,
): Promise<PatientLookup> {
  const candidates = await q.query.patients.findMany({
    where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)),
    orderBy: (p, { asc }) => [asc(p.createdAt)],
  });
  if (!candidates.length) return { kind: "none" };
  if (!opts.firstName && !opts.dobHash) return { kind: "ambiguous", candidates };

  let matches = candidates;
  if (opts.dobHash) {
    matches = matches.filter((c) => hashesEqual(c.dobHash, opts.dobHash));
    if (opts.firstName) {
      const byName = matches.filter((c) => sameName(c.firstName, opts.firstName));
      if (byName.length) matches = byName;
    }
  } else if (opts.firstName) {
    matches = matches.filter((c) => sameName(c.firstName, opts.firstName));
    if (opts.lastName && matches.length > 1) {
      const byLast = matches.filter((c) => sameName(c.lastName, opts.lastName));
      if (byLast.length) matches = byLast;
    }
  }

  if (matches.length === 1) return { kind: "match", patient: matches[0] };
  if (matches.length > 1) return { kind: "ambiguous", candidates: matches };
  return { kind: "none" };
}

/**
 * Resolve a non-sensitive greeting name hint for an inbound phone number from prior patients,
 * CRM inquiry leads, and past calls without verifying or disclosing appointment data.
 */
export async function resolveInboundCallerHint(
  clinicId: string,
  rawFrom: string,
  excludeCallId?: string,
  q: Q = db,
): Promise<InboundCallerHint | null> {
  const phone = normalizeUsPhone(rawFrom) ?? normalizeE164(rawFrom);
  if (!phone) return null;
  const fromCandidates = phone === rawFrom ? [phone] : [phone, rawFrom];
  const [patients, leads, priorCalls] = await Promise.all([
    q.query.patients.findMany({
      where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)),
      orderBy: [desc(schema.patients.updatedAt), desc(schema.patients.createdAt)],
      columns: { id: true, firstName: true, updatedAt: true, createdAt: true },
    }),
    q.query.leads.findMany({
      where: and(eq(schema.leads.clinicId, clinicId), eq(schema.leads.phone, phone)),
      orderBy: [desc(schema.leads.lastActivityAt), desc(schema.leads.createdAt)],
      limit: 5,
      columns: { name: true, patientId: true, lastActivityAt: true, createdAt: true },
    }),
    q.query.calls.findMany({
      where: and(
        eq(schema.calls.clinicId, clinicId),
        inArray(schema.calls.fromNumber, fromCandidates),
        ...(excludeCallId ? [ne(schema.calls.id, excludeCallId)] : []),
      ),
      orderBy: desc(schema.calls.startedAt),
      limit: 5,
      columns: { patientId: true },
    }),
  ]);
  return selectInboundCallerHint({ patients, leads, priorCalls });
}

export async function createPatient(
  clinicId: string,
  phone: string,
  data: PatientData = {},
  q: Q = db,
): Promise<Patient> {
  await q.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${clinicId}:${phone}`}, 0))`);
  const { dateOfBirth, insurance, consentSource, ...plain } = data;
  const dob = normalizeDob(dateOfBirth);
  const extra: Partial<Patient> = {};
  if (dob) { extra.dobHash = dobHash(dob); extra.dobEnc = encrypt(dob); }
  if (insurance) extra.insuranceEnc = encrypt(insurance.slice(0, 200));
  if (plain.callConsent === true) {
    extra.callConsentAt = new Date();
    extra.callConsentSource = consentSource ?? "STAFF";
    extra.callOptOut = false;
  }
  const clean = { ...Object.fromEntries(Object.entries(plain).filter(([, v]) => v !== undefined && v !== null && v !== "")), ...extra };
  const [p] = await q.insert(schema.patients).values({ clinicId, phone, ...clean }).returning();
  return p;
}

export async function upsertPatient(
  clinicId: string,
  phone: string,
  data: PatientData = {},
  q: Q = db,
): Promise<Patient> {
  const candidates = await q.query.patients.findMany({
    where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)),
    orderBy: (p, { asc }) => [asc(p.createdAt)],
  });
  const { dateOfBirth, insurance, consentSource, ...plain } = data;
  const dob = normalizeDob(dateOfBirth);
  const targetDobHash = dob ? dobHash(dob) : null;

  let existing: Patient | undefined;
  if (candidates.length) {
    if (plain.firstName) {
      existing = candidates.find(
        (c) =>
          c.firstName &&
          sameName(c.firstName, plain.firstName!) &&
          (!targetDobHash || !c.dobHash || c.dobHash === targetDobHash),
      );
    } else if (targetDobHash) {
      existing = candidates.find((c) => c.dobHash === targetDobHash);
    }
    if (!existing && (plain.firstName || targetDobHash)) {
      existing = candidates.find((c) => !c.firstName && !c.dobHash);
    }
    if (!existing && !plain.firstName && !targetDobHash) {
      existing = candidates[0];
    }
  }

  const extra: Partial<Patient> = {};
  // Never overwrite a DOB already on file from a phone call (that would let a caller re-key the identity check)
  if (dob && !existing?.dobHash) { extra.dobHash = targetDobHash!; extra.dobEnc = encrypt(dob); }
  if (insurance) extra.insuranceEnc = encrypt(insurance.slice(0, 200));
  if (plain.callConsent === true) {
    extra.callConsentAt = new Date();
    extra.callConsentSource = consentSource ?? "STAFF";
    extra.callOptOut = false;
  }
  const clean = { ...Object.fromEntries(Object.entries(plain).filter(([, v]) => v !== undefined && v !== null && v !== "")), ...extra };
  if (existing) {
    if (Object.keys(clean).length) {
      const [p] = await q.update(schema.patients).set(clean).where(eq(schema.patients.id, existing.id)).returning();
      return p;
    }
    return existing;
  }
  const [p] = await q.insert(schema.patients).values({ clinicId, phone, ...clean }).returning();
  return p;
}

export interface BookInput {
  clinicId: string;
  patientId?: string;
  patientPhone: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  startAt: string; // ISO
  endAt?: string; // optional explicit endAt (e.g. from NexHealth slot)
  serviceId?: string | null;
  providerId?: string | null;
  nexProviderId?: string;
  nexOperatoryId?: string;
  reason?: string;
  source: "AI_CALL" | "AI_OUTBOUND" | "SMS" | "STAFF";
  smsConsent?: boolean;
  callConsent?: boolean;
  dateOfBirth?: string;
  insurance?: string;
  rescheduledFromId?: string;
  allowEditExisting?: boolean;
}

export interface BookResult {
  appointment: Appointment;
  patientId: string;
  patientCreated: boolean;
  pendingSync?: boolean;
  fallbackRequest?: boolean;
  smsSent?: boolean;
}

async function resolvePatientForBooking(
  tx: Q,
  clinic: Clinic,
  input: BookInput,
): Promise<{ patient: Patient; patientCreated: boolean }> {
  const dob = normalizeDob(input.dateOfBirth);
  const targetDobHash = dob ? dobHash(dob) : null;
  let patient: Patient | undefined;
  let patientCreated = false;
  if (input.patientId) {
    patient = await tx.query.patients.findFirst({
      where: and(eq(schema.patients.id, input.patientId), eq(schema.patients.clinicId, clinic.id)),
    });
  }
  if (!patient) {
    const lookup = await findPatientForPhone(
      clinic.id,
      input.patientPhone,
      { firstName: input.firstName, lastName: input.lastName, dobHash: targetDobHash },
      tx,
    );
    if (lookup.kind === "ambiguous") {
      throw badRequest("Ask for the last name and date of birth to tell the people on this number apart.");
    }
    if (lookup.kind === "match") {
      patient = lookup.patient;
    } else {
      patient = await createPatient(clinic.id, input.patientPhone, {
        firstName: input.firstName,
        lastName: input.lastName,
        email: input.email,
        smsConsent: input.smsConsent,
        callConsent: input.callConsent,
        dateOfBirth: input.dateOfBirth,
        insurance: input.insurance,
        consentSource: input.source,
      }, tx);
      patientCreated = true;
    }
  }
  if (!patientCreated && input.allowEditExisting !== false) {
    const patch: Partial<Patient> = {};
    if (input.firstName && !patient.firstName) patch.firstName = input.firstName;
    if (input.lastName && !patient.lastName) patch.lastName = input.lastName;
    if (input.email && !patient.email) patch.email = input.email;
    if (input.smsConsent !== undefined && !patient.smsConsent) patch.smsConsent = input.smsConsent;
    if (input.callConsent === true && !patient.callConsent) {
      patch.callConsent = true;
      patch.callConsentAt = new Date();
      patch.callConsentSource = input.source;
      patch.callOptOut = false;
    }
    if (dob && !patient.dobHash) { patch.dobHash = targetDobHash!; patch.dobEnc = encrypt(dob); }
    if (input.insurance) patch.insuranceEnc = encrypt(input.insurance.slice(0, 200));
    if (Object.keys(patch).length) {
      const [updated] = await tx.update(schema.patients).set(patch).where(eq(schema.patients.id, patient.id)).returning();
      patient = updated;
    }
  }
  return { patient, patientCreated };
}

async function assertNoPatientOverlap(
  tx: Q,
  clinicId: string,
  patientId: string,
  startAt: Date,
  endAt: Date,
  excludeId?: string,
): Promise<void> {
  const samePatientActive = await tx.query.appointments.findMany({
    where: and(
      eq(schema.appointments.clinicId, clinicId),
      eq(schema.appointments.patientId, patientId),
      inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
    ),
    columns: { id: true, startAt: true, endAt: true },
  });
  const dup = samePatientActive.find((a) => a.id !== excludeId && overlaps(startAt, endAt, a.startAt, a.endAt));
  if (dup) throw new HttpError(409, "You already have an appointment at that time.");
}

async function notifyNewBooking(clinic: Clinic, appt: Appointment, rescheduledFromId?: string, suffix?: string) {
  const when = speakable(appt.startAt, clinic.timezone);
  try {
    await notifyClinic(
      clinic.id,
      "NEW_BOOKING",
      rescheduledFromId ? "Appointment rescheduled" : "New appointment booked",
      `${rescheduledFromId ? "Rescheduled" : "Booked"} by AI for ${when}.${suffix ? ` ${suffix}` : " Open the app for details."}`,
      `/appointments/${appt.id}`,
    );
  } catch (e) { console.error("[post-commit notify]", (e as Error).message); }
}

/** Book a slot. Serialized per clinic with an advisory lock so two callers can't take the same slot. */
export async function bookAppointment(input: BookInput): Promise<BookResult> {
  const clinic = await getClinic(input.clinicId);
  const start = DateTime.fromISO(input.startAt);
  if (!start.isValid) throw badRequest("Invalid startAt");
  const localDate = start.setZone(clinic.timezone).toISODate()!;

  if (isLiveNexhealthClinic(clinic)) {
    const startDate = start.toUTC().toJSDate();
    const durationMin = await serviceDuration(clinic, input.serviceId);
    const parsedEnd = input.endAt ? DateTime.fromISO(input.endAt) : null;
    const endDate = parsedEnd?.isValid ? parsedEnd.toUTC().toJSDate() : start.plus({ minutes: durationMin }).toUTC().toJSDate();
    if (endDate <= startDate) throw badRequest("Invalid appointment end time");

    let resolvedProviderId = input.providerId ?? null;
    if (!resolvedProviderId && input.nexProviderId) {
      const hit = Object.entries(clinic.pmsProviderMap ?? {}).find(([, nex]) => String(nex) === String(input.nexProviderId));
      if (hit) resolvedProviderId = hit[0];
    }

    const prep = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${clinic.id}:nex:${localDate}`}, 0))`);
      const { patient, patientCreated } = await resolvePatientForBooking(tx, clinic, input);
      await assertNoPatientOverlap(tx, clinic.id, patient.id, startDate, endDate, input.rescheduledFromId);

      // Respect manual blocks and concurrent PENDING_SYNC bookings on the same slot
      const blocks = await tx.query.providerBlocks.findMany({
        where: and(
          eq(schema.providerBlocks.clinicId, clinic.id),
          lt(schema.providerBlocks.startAt, endDate),
          gte(schema.providerBlocks.endAt, startDate),
        ),
      });
      if (blocks.some((b) => b.providerId === null || (resolvedProviderId && b.providerId === resolvedProviderId))) {
        throw new HttpError(409, "That time is no longer available");
      }
      if (resolvedProviderId) {
        const pendingSameProv = await tx.query.appointments.findFirst({
          where: and(
            eq(schema.appointments.clinicId, clinic.id),
            eq(schema.appointments.providerId, resolvedProviderId),
            eq(schema.appointments.pmsSyncStatus, "PENDING_SYNC"),
            inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
            lt(schema.appointments.startAt, endDate),
            gte(schema.appointments.endAt, startDate),
          ),
          columns: { id: true },
        });
        if (pendingSameProv && pendingSameProv.id !== input.rescheduledFromId) {
          throw new HttpError(409, "That time is no longer available");
        }
      }

      const [created] = await tx.insert(schema.appointments).values({
        clinicId: clinic.id,
        patientId: patient.id,
        providerId: resolvedProviderId,
        serviceId: input.serviceId ?? null,
        startAt: startDate,
        endAt: endDate,
        source: input.source,
        reason: input.reason?.slice(0, 200),
        rescheduledFromId: input.rescheduledFromId,
        pmsSyncStatus: "PENDING_SYNC",
      }).returning();
      return { created, patient, patientCreated };
    });

    const svc = input.serviceId
      ? await db.query.services.findFirst({ where: eq(schema.services.id, input.serviceId), columns: { name: true } })
      : null;

    try {
      const nexRes = await pushNexhealthAppointment(
        clinic,
        { ...prep.created, service: svc ?? null },
        prep.patient,
        { nexProviderId: input.nexProviderId, nexOperatoryId: input.nexOperatoryId },
      );
      if (input.rescheduledFromId) {
        const oldAppt = await db.query.appointments.findFirst({
          where: and(eq(schema.appointments.id, input.rescheduledFromId), eq(schema.appointments.clinicId, clinic.id)),
        });
        await db
          .update(schema.appointments)
          .set({ status: "RESCHEDULED", statusChangedAt: new Date() })
          .where(and(eq(schema.appointments.id, input.rescheduledFromId), eq(schema.appointments.clinicId, clinic.id)));
        await cancelOpenTasks(input.rescheduledFromId);
        if (oldAppt?.pmsAppointmentId) queueNexhealthCancel(clinic, oldAppt.pmsAppointmentId);
      }

      const fresh = (await db.query.appointments.findFirst({ where: eq(schema.appointments.id, prep.created.id) })) ?? prep.created;
      if (input.source !== "STAFF") {
        await notifyNewBooking(
          clinic,
          fresh,
          input.rescheduledFromId,
          nexRes.foreignId ? undefined : "Syncing with practice software.",
        );
      }

      if (nexRes.foreignId) {
        let smsSent = false;
        try {
          const [claimed] = await db
            .update(schema.appointments)
            .set({ confirmationSmsSentAt: new Date() })
            .where(and(eq(schema.appointments.id, fresh.id), isNull(schema.appointments.confirmationSmsSentAt)))
            .returning();
          if (claimed) {
            const r = await sendSms(clinic, prep.patient, await bookedText(clinic, prep.patient, fresh), "BOOKED", { appointmentId: fresh.id });
            smsSent = r.sent;
          }
        } catch (e) { console.error("[post-commit sms]", (e as Error).message); }
        return { appointment: fresh, patientId: prep.patient.id, patientCreated: prep.patientCreated, pendingSync: false, fallbackRequest: false, smsSent };
      }

      // Confirmation SMS waits for NexHealth webhook `.complete` (or 15-min safety net)
      return { appointment: fresh, patientId: prep.patient.id, patientCreated: prep.patientCreated, pendingSync: true, fallbackRequest: false, smsSent: false };
    } catch (e) {
      if (e instanceof NexhealthError && e.code === "SLOT_TAKEN") {
        await db.delete(schema.appointments).where(eq(schema.appointments.id, prep.created.id)).catch(() => {});
        throw new HttpError(409, "That time is no longer available");
      }
      // Graceful degradation per doc: fall back to request mode and alert front desk
      const msg = scrub((e as Error).message).slice(0, 300);
      const [fallbackRow] = await db
        .update(schema.appointments)
        .set({ pmsSyncStatus: "FAILED", pmsError: msg })
        .where(eq(schema.appointments.id, prep.created.id))
        .returning();
      if (input.rescheduledFromId) {
        await db
          .update(schema.appointments)
          .set({ status: "RESCHEDULED", statusChangedAt: new Date() })
          .where(and(eq(schema.appointments.id, input.rescheduledFromId), eq(schema.appointments.clinicId, clinic.id)));
        await cancelOpenTasks(input.rescheduledFromId);
      }
      await notifyClinic(
        clinic.id,
        "PMS_SYNC_FAILED",
        "Booking request needs manual confirmation",
        "NexHealth did not respond in time. A booking request was saved — open Appointments to add it to your PMS and confirm with the patient.",
        `/appointments/${prep.created.id}`,
      ).catch(() => {});
      return {
        appointment: fallbackRow ?? prep.created,
        patientId: prep.patient.id,
        patientCreated: prep.patientCreated,
        pendingSync: false,
        fallbackRequest: true,
        smsSent: false,
      };
    }
  }

  const appt = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${clinic.id}:${input.providerId ?? "any"}:${localDate}`}, 0))`);
    const free = await getAvailability({
      clinicId: clinic.id,
      date: localDate,
      serviceId: input.serviceId,
      providerId: input.providerId,
      excludeAppointmentId: input.rescheduledFromId,
      skipLivePms: true,
    }, tx);
    const slot = free.find((s) => Date.parse(s.startAt) === start.toMillis());
    if (!slot) throw new HttpError(409, "That time is no longer available");

    const { patient, patientCreated } = await resolvePatientForBooking(tx, clinic, input);
    await assertNoPatientOverlap(tx, clinic.id, patient.id, new Date(slot.startAt), new Date(slot.endAt), input.rescheduledFromId);

    if (input.rescheduledFromId) {
      await tx
        .update(schema.appointments)
        .set({ status: "RESCHEDULED", statusChangedAt: new Date() })
        .where(and(eq(schema.appointments.id, input.rescheduledFromId), eq(schema.appointments.clinicId, clinic.id)));
      await cancelOpenTasks(input.rescheduledFromId, tx);
    }

    const [created] = await tx
      .insert(schema.appointments)
      .values({
        clinicId: clinic.id,
        patientId: patient.id,
        providerId: slot.providerId,
        serviceId: input.serviceId ?? null,
        startAt: new Date(slot.startAt),
        endAt: new Date(slot.endAt),
        source: input.source,
        reason: input.reason?.slice(0, 200),
        rescheduledFromId: input.rescheduledFromId,
      })
      .returning();
    return { created, patient, patientCreated };
  });

  // S-10: post-commit side effects must never fail the committed booking response
  if (input.source !== "STAFF") {
    await notifyNewBooking(clinic, appt.created, input.rescheduledFromId);
  }
  let smsSent = false;
  try {
    const r = await sendSms(clinic, appt.patient, await bookedText(clinic, appt.patient, appt.created), "BOOKED");
    smsSent = r.sent;
  } catch (e) { console.error("[post-commit sms]", (e as Error).message); }
  try {
    queuePmsPush(clinic, appt.created.id, input.rescheduledFromId);
  } catch (e) { console.error("[post-commit pms]", (e as Error).message); }
  return { appointment: appt.created, patientId: appt.patient.id, patientCreated: appt.patientCreated, pendingSync: false, fallbackRequest: false, smsSent };
}

export { cancelOpenTasks };

/** Staff (or the auto no-show job) marks what happened. Triggers follow-ups. */
export async function setAppointmentStatus(
  clinicId: string,
  appointmentId: string,
  status: "BOOKED" | "CONFIRMED" | "SHOWED" | "NO_SHOW" | "CANCELLED",
): Promise<Appointment> {
  const clinic = await getClinic(clinicId);
  const existing = await db.query.appointments.findFirst({
    where: and(eq(schema.appointments.id, appointmentId), eq(schema.appointments.clinicId, clinicId)),
  });
  if (!existing) throw notFound("Appointment not found");

  const [appt] = await db
    .update(schema.appointments)
    .set({ status, statusChangedAt: new Date(), confirmedAt: status === "CONFIRMED" ? new Date() : existing.confirmedAt })
    .where(eq(schema.appointments.id, appointmentId))
    .returning();

  // S-11: a cancelled visit stops every pending follow-up. Status changes (e.g. Came <-> No-show or Undo)
  // cancel stale pending follow-ups so unrelated reminders keep running cleanly.
  if (status === "CANCELLED") {
    await cancelOpenTasks(appointmentId);
  } else if (status !== existing.status) {
    const stale: ("FEEDBACK" | "NO_SHOW_REBOOK")[] =
      status === "NO_SHOW" ? ["FEEDBACK"] : status === "SHOWED" ? ["NO_SHOW_REBOOK"] : ["FEEDBACK", "NO_SHOW_REBOOK"];
    await db.update(schema.outboundTasks).set({ status: "CANCELLED", lastError: `appointment marked ${status}` })
      .where(and(
        eq(schema.outboundTasks.appointmentId, appointmentId),
        eq(schema.outboundTasks.status, "PENDING"),
        inArray(schema.outboundTasks.purpose, stale),
      ));
  }
  if (status === "CANCELLED" && existing.status !== "CANCELLED") {
    queuePmsPush(clinic, appointmentId);
    queueNexhealthCancel(clinic, existing.pmsAppointmentId);
    const apptDate = DateTime.fromJSDate(appt.startAt, { zone: clinic.timezone }).toISODate();
    const waiting = await db.query.waitlist.findFirst({
      where: and(eq(schema.waitlist.clinicId, clinicId), eq(schema.waitlist.status, "WAITING")),
    });
    if (waiting) {
      await notifyClinic(clinicId, "NEW_LEAD", "Slot opened — waitlist", `A slot opened on ${apptDate ?? "the schedule"}. Check Waitlist in Appointments.`, "/appointments");
    }
  }
  const now = DateTime.now().setZone(clinic.timezone);
  const f = features(clinic);

  if (status === "NO_SHOW" && existing.status !== "NO_SHOW" && clinic.noShowFollowUp && f.noShowCalls) {
    const at = nextCallingTime(now.plus({ minutes: clinic.noShowDelayMinutes }), clinic.callingHoursStart, clinic.callingHoursEnd);
    await db.insert(schema.outboundTasks).values({
      clinicId, patientId: appt.patientId, appointmentId, purpose: "NO_SHOW_REBOOK", channel: "CALL", nextAttemptAt: at.toJSDate(),
    });
  }
  if (status === "SHOWED" && existing.status !== "SHOWED") {
    await db.update(schema.patients).set({ isNew: false, lastVisitAt: appt.startAt }).where(eq(schema.patients.id, appt.patientId));
    if (clinic.feedbackEnabled && f.feedback) {
      const at = nextCallingTime(now.plus({ minutes: clinic.feedbackDelayMinutes }), clinic.callingHoursStart, clinic.callingHoursEnd);
      await db.insert(schema.outboundTasks).values({
        clinicId, patientId: appt.patientId, appointmentId, purpose: "FEEDBACK", channel: clinic.feedbackChannel, nextAttemptAt: at.toJSDate(),
      });
    }
  }
  return appt;
}
