import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { db, schema } from "../db";
import type { Appointment, Clinic, Patient } from "../db/schema";
import { encrypt } from "../lib/crypto";
import { badRequest, HttpError, notFound } from "../lib/http";
import { dobHash, normalizeDob } from "../lib/identity";
import { nextCallingTime, openWindows, speakable } from "../lib/time";
import { notifyClinic } from "./notify";
import { sendSms } from "./sms";
import { bookedText } from "./smsText";
import { queuePmsPush } from "./pmsQueue";
import { features } from "./plans";

/** Statuses that occupy a slot on the calendar. */
export const ACTIVE_STATUSES = ["BOOKED", "CONFIRMED", "SHOWED"] as const;

export interface Slot {
  startAt: string; // ISO (UTC)
  endAt: string;
  label: string; // "Tuesday, March 3 at 2:30 PM" in clinic time
  providerId: string | null;
  providerName: string | null;
}

export interface SessionSlot {
  startAt: string;
  when: string;
  partOfDay: "morning" | "afternoon" | "evening";
  providerId: string | null;
  providerName: string | null;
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

interface BusyBlock {
  id: string;
  providerId: string | null;
  startAt: Date;
  endAt: Date;
}

interface InternalSlot extends Slot {
  freeProviders: Array<{ id: string; name: string }>;
}

async function loadScheduleContext(opts: {
  clinic: Clinic;
  rangeStart: Date;
  rangeEnd: Date;
  providerId?: string | null;
  providersOverride?: Array<{ id: string; name: string }>;
  excludeAppointmentId?: string;
}, q: Q = db) {
  const { clinic, rangeStart, rangeEnd, excludeAppointmentId } = opts;
  const fetchProviders = () =>
    opts.providersOverride
      ? Promise.resolve(opts.providersOverride)
      : q.query.providers.findMany({
          where: and(eq(schema.providers.clinicId, clinic.id), eq(schema.providers.active, true)),
        });
  const fetchRangeAppts = () =>
    q.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinic.id),
        lt(schema.appointments.startAt, rangeEnd),
        gte(schema.appointments.endAt, rangeStart),
      ),
      columns: { id: true, status: true, providerId: true, startAt: true, endAt: true, pmsAptNum: true },
    });
  const fetchPmsBusy = () =>
    q.query.pmsBusyBlocks.findMany({
      where: and(
        eq(schema.pmsBusyBlocks.clinicId, clinic.id),
        lt(schema.pmsBusyBlocks.startAt, rangeEnd),
        gte(schema.pmsBusyBlocks.endAt, rangeStart),
      ),
    });
  const fetchExcluded = () =>
    excludeAppointmentId
      ? q.query.appointments.findFirst({ where: eq(schema.appointments.id, excludeAppointmentId), columns: { pmsAptNum: true } })
      : Promise.resolve(null);

  // A Drizzle transaction (`q !== db`) shares one PoolClient — run queries sequentially on `tx` to avoid pg concurrent-query warnings;
  // on the top-level pool (`q === db`), run in parallel.
  let providersRaw: Array<{ id: string; name: string }>;
  let rangeAppts: Awaited<ReturnType<typeof fetchRangeAppts>>;
  let pmsBusy: Awaited<ReturnType<typeof fetchPmsBusy>>;
  let excludedRow: Awaited<ReturnType<typeof fetchExcluded>>;
  if (q === db) {
    [providersRaw, rangeAppts, pmsBusy, excludedRow] = await Promise.all([
      fetchProviders(),
      fetchRangeAppts(),
      fetchPmsBusy(),
      fetchExcluded(),
    ]);
  } else {
    providersRaw = await fetchProviders();
    rangeAppts = await fetchRangeAppts();
    pmsBusy = await fetchPmsBusy();
    excludedRow = await fetchExcluded();
  }

  const providers = opts.providerId
    ? providersRaw.filter((p) => p.id === opts.providerId)
    : providersRaw;
  if (opts.providerId && !providers.length) throw badRequest("Unknown provider");

  const activeSet = new Set<string>(ACTIVE_STATUSES);
  const booked: BusyBlock[] = rangeAppts
    .filter((a) => a.id !== excludeAppointmentId && activeSet.has(a.status))
    .map((a) => ({ id: a.id, providerId: a.providerId, startAt: a.startAt, endAt: a.endAt }));

  // Our own bookings that were pushed to the PMS come back as busy blocks; don't count them twice.
  const pushed = new Set(
    rangeAppts
      .filter((a) => a.pmsAptNum !== null && a.id !== excludeAppointmentId)
      .map((a) => a.pmsAptNum),
  );
  const excludedAptNum = excludedRow?.pmsAptNum ?? null;
  for (const b of pmsBusy) {
    if (pushed.has(b.pmsAptNum) || b.pmsAptNum === excludedAptNum) continue;
    booked.push({ id: `pms:${b.pmsAptNum}`, providerId: b.providerId, startAt: b.startAt, endAt: b.endAt });
  }

  return { providers, booked };
}

function computeDaySlots(
  clinic: Clinic,
  date: string,
  duration: number,
  providers: Array<{ id: string; name: string }>,
  booked: BusyBlock[],
  earliest: DateTime,
): InternalSlot[] {
  const tz = clinic.timezone;
  const windows = openWindows(clinic.businessHours, date, tz);
  if (!windows.length) return [];

  const clashes = (providerId: string | null, start: Date, end: Date) =>
    booked.some((a) => (a.providerId === null || providerId === null || a.providerId === providerId) && overlaps(start, end, a.startAt, a.endAt));

  const slots: InternalSlot[] = [];
  for (const [wStart, wEnd] of windows) {
    for (let s = wStart; s.plus({ minutes: duration }) <= wEnd; s = s.plus({ minutes: clinic.slotMinutes })) {
      if (s < earliest) continue;
      const start = s.toJSDate();
      const end = s.plus({ minutes: duration }).toJSDate();

      if (providers.length === 0) {
        // No providers configured: one appointment at a time.
        if (!clashes(null, start, end)) {
          slots.push({
            startAt: start.toISOString(),
            endAt: end.toISOString(),
            label: speakable(start, tz),
            providerId: null,
            providerName: null,
            freeProviders: [],
          });
        }
        continue;
      }

      const freeProviders = providers.filter(
        (p) => !booked.some((a) => (a.providerId === p.id || a.providerId === null) && overlaps(start, end, a.startAt, a.endAt)),
      );
      if (freeProviders.length > 0) {
        const free = freeProviders[0];
        slots.push({
          startAt: start.toISOString(),
          endAt: end.toISOString(),
          label: speakable(start, tz),
          providerId: free.id,
          providerName: free.name,
          freeProviders,
        });
      }
    }
  }
  return slots;
}

const stripFreeProviders = ({ freeProviders: _fp, ...slot }: InternalSlot): Slot => slot;

/** Free slots for one local date. With providers: a slot is free if any (or the chosen) provider is free. */
export async function getAvailability(opts: {
  clinicId: string;
  clinic?: Clinic;
  durationMin?: number;
  date: string; // YYYY-MM-DD in clinic time
  serviceId?: string | null;
  providerId?: string | null;
  excludeAppointmentId?: string;
}, q: Q = db): Promise<Slot[]> {
  const clinic = opts.clinic ?? (await getClinic(opts.clinicId, q));
  const tz = clinic.timezone;
  const windows = openWindows(clinic.businessHours, opts.date, tz);
  if (!windows.length) return [];

  const dayStart = DateTime.fromISO(opts.date, { zone: tz }).startOf("day");
  const dayEnd = dayStart.plus({ days: 1 });
  let duration: number;
  let ctx: Awaited<ReturnType<typeof loadScheduleContext>>;
  if (q === db) {
    [duration, ctx] = await Promise.all([
      opts.durationMin !== undefined ? Promise.resolve(opts.durationMin) : serviceDuration(clinic, opts.serviceId, q),
      loadScheduleContext({
        clinic,
        rangeStart: dayStart.toJSDate(),
        rangeEnd: dayEnd.toJSDate(),
        providerId: opts.providerId,
        excludeAppointmentId: opts.excludeAppointmentId,
      }, q),
    ]);
  } else {
    duration = opts.durationMin !== undefined ? opts.durationMin : await serviceDuration(clinic, opts.serviceId, q);
    ctx = await loadScheduleContext({
      clinic,
      rangeStart: dayStart.toJSDate(),
      rangeEnd: dayEnd.toJSDate(),
      providerId: opts.providerId,
      excludeAppointmentId: opts.excludeAppointmentId,
    }, q);
  }
  const earliest = DateTime.now().plus({ minutes: 30 }); // don't offer slots starting in < 30 min
  return computeDaySlots(clinic, opts.date, duration, ctx.providers, ctx.booked, earliest).map(stripFreeProviders);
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
}): Promise<Slot[]> {
  const clinic = await getClinic(opts.clinicId);
  const tz = clinic.timezone;
  const limit = opts.limit ?? 3;
  const days = opts.days ?? 14;
  const startDay = (opts.fromDate ? DateTime.fromISO(opts.fromDate, { zone: tz }) : DateTime.now().setZone(tz)).startOf("day");
  const rangeEnd = startDay.plus({ days });

  const [duration, ctx] = await Promise.all([
    serviceDuration(clinic, opts.serviceId),
    loadScheduleContext({
      clinic,
      rangeStart: startDay.toJSDate(),
      rangeEnd: rangeEnd.toJSDate(),
      providerId: opts.providerId,
      excludeAppointmentId: opts.excludeAppointmentId,
    }),
  ]);

  const earliest = DateTime.now().plus({ minutes: 30 });
  const out: Slot[] = [];
  for (let i = 0, day = startDay; i < days && out.length < limit; i++, day = day.plus({ days: 1 })) {
    const slots = computeDaySlots(clinic, day.toISODate()!, duration, ctx.providers, ctx.booked, earliest);
    let addedForDay = 0;
    for (const s of slots) {
      const hour = DateTime.fromISO(s.startAt).setZone(tz).hour;
      const pod = opts.partOfDay ?? "any";
      if (pod === "morning" && hour >= 12) continue;
      if (pod === "afternoon" && (hour < 12 || hour >= 17)) continue;
      if (pod === "evening" && hour < 17) continue;
      out.push(stripFreeProviders(s));
      addedForDay++;
      // Spread suggestions: at most 2 per day
      if (addedForDay >= 2 || out.length >= limit) break;
    }
  }
  return out;
}

function partOfDayFor(hour: number): "morning" | "afternoon" | "evening" {
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  return "evening";
}

function pickRepresentativeDaySlots(
  slots: InternalSlot[],
  tz: string,
  maxPerDay: number,
): InternalSlot[] {
  if (!slots.length) return [];
  const withHour = slots.map((s) => ({ slot: s, dt: DateTime.fromISO(s.startAt).setZone(tz) }));
  const morning = withHour.filter((x) => x.dt.hour < 12);
  const afternoon = withHour.filter((x) => x.dt.hour >= 12 && x.dt.hour < 17);
  const evening = withHour.filter((x) => x.dt.hour >= 17);

  const picked: InternalSlot[] = [];
  const seen = new Set<string>();
  const add = (item?: { slot: InternalSlot }) => {
    if (!item || seen.has(item.slot.startAt)) return;
    seen.add(item.slot.startAt);
    picked.push(item.slot);
  };

  // Prefer natural front-desk times: ~9:30-10:30 AM, ~2:00-2:30 PM, ~3:30-4:30 PM (or earliest available)
  const bestMorning = morning.find((x) => x.dt.hour >= 9 && x.dt.hour <= 11) ?? morning[0];
  const bestAfternoon = afternoon.find((x) => x.dt.hour >= 14 && x.dt.hour <= 15) ?? afternoon[0];
  const lateAfternoon = [...afternoon].reverse().find((x) => x.dt.hour >= 15) ?? evening[0];

  add(bestMorning);
  add(bestAfternoon);
  if (picked.length < maxPerDay) add(lateAfternoon);
  for (const x of withHour) {
    if (picked.length >= maxPerDay) break;
    add(x);
  }
  return picked.slice(0, maxPerDay);
}

/**
 * Pre-fetch a representative set of upcoming open slots at call start so the voice receptionist
 * can offer real appointment times immediately without waiting for a separate tool round trip.
 */
export async function findSessionSlots(opts: {
  clinic: Clinic;
  services: Array<{ durationMin: number }>;
  providers: Array<{ id: string; name: string }>;
  days?: number;
  maxSlots?: number;
}): Promise<SessionSlot[]> {
  const { clinic } = opts;
  const tz = clinic.timezone;
  const days = opts.days ?? 7;
  const maxSlots = opts.maxSlots ?? 12;
  const startDay = DateTime.now().setZone(tz).startOf("day");
  const rangeEnd = startDay.plus({ days });

  const ctx = await loadScheduleContext({
    clinic,
    rangeStart: startDay.toJSDate(),
    rangeEnd: rangeEnd.toJSDate(),
    providersOverride: opts.providers,
  });

  // Prefer slots wide enough for up to 60-min services (new patient exams/cleanings) so bookings never hit 409;
  // fall back to clinic.slotMinutes if the week has only shorter openings.
  const longestCommon = opts.services.length
    ? Math.min(60, Math.max(clinic.slotMinutes, ...opts.services.map((s) => s.durationMin)))
    : clinic.slotMinutes;
  const durations = longestCommon > clinic.slotMinutes ? [longestCommon, clinic.slotMinutes] : [clinic.slotMinutes];

  const earliest = DateTime.now().plus({ minutes: 30 });
  for (const dur of durations) {
    const out: SessionSlot[] = [];
    let openDaysUsed = 0;
    let providerTurn = 0;
    for (let i = 0, day = startDay; i < days && out.length < maxSlots && openDaysUsed < 5; i++, day = day.plus({ days: 1 })) {
      const daySlots = computeDaySlots(clinic, day.toISODate()!, dur, ctx.providers, ctx.booked, earliest);
      if (!daySlots.length) continue;
      openDaysUsed++;
      const chosen = pickRepresentativeDaySlots(daySlots, tz, Math.min(3, maxSlots - out.length));
      for (const s of chosen) {
        const dt = DateTime.fromISO(s.startAt).setZone(tz);
        const pickedProvider = s.freeProviders.length
          ? s.freeProviders[providerTurn++ % s.freeProviders.length]
          : null;
        out.push({
          startAt: s.startAt,
          when: s.label,
          partOfDay: partOfDayFor(dt.hour),
          providerId: pickedProvider?.id ?? s.providerId,
          providerName: pickedProvider?.name ?? s.providerName,
        });
      }
    }
    if (out.length > 0) return out;
  }
  return [];
}

export async function upsertPatient(
  clinicId: string,
  phone: string,
  data: Partial<Pick<Patient, "firstName" | "lastName" | "email" | "smsConsent" | "callConsent">> & {
    dateOfBirth?: string;
    insurance?: string;
    consentSource?: string;
  } = {},
  q: Q = db,
): Promise<Patient> {
  const existing = await q.query.patients.findFirst({
    where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)),
  });
  const { dateOfBirth, insurance, consentSource, ...plain } = data;
  const extra: Partial<Patient> = {};
  const dob = normalizeDob(dateOfBirth);
  // Never overwrite a DOB already on file from a phone call (that would let a caller re-key the identity check)
  if (dob && !existing?.dobHash) { extra.dobHash = dobHash(dob); extra.dobEnc = encrypt(dob); }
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
  clinic?: Clinic;
  durationMin?: number;
  patientPhone: string;
  patientName?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  startAt: string; // ISO
  serviceId?: string | null;
  providerId?: string | null;
  reason?: string;
  source: "AI_CALL" | "AI_OUTBOUND" | "SMS" | "STAFF";
  smsConsent?: boolean;
  callConsent?: boolean;
  dateOfBirth?: string;
  insurance?: string;
  rescheduledFromId?: string;
}

/** Book a slot. Serialized per clinic with an advisory lock so two callers can't take the same slot. */
export async function bookAppointment(input: BookInput): Promise<Appointment> {
  const clinic = input.clinic ?? (await getClinic(input.clinicId));
  const durationMin = input.durationMin ?? (await serviceDuration(clinic, input.serviceId));
  // If an ISO timestamp lacks an explicit timezone offset (e.g. from fallback slots), interpret it in clinic local time
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(input.startAt);
  const start = hasZone ? DateTime.fromISO(input.startAt) : DateTime.fromISO(input.startAt, { zone: clinic.timezone });
  if (!start.isValid) throw badRequest("Invalid startAt");
  const localDate = start.setZone(clinic.timezone).toISODate()!;

  const appt = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${clinic.id}))`);
    const free = await getAvailability({
      clinicId: clinic.id,
      clinic,
      durationMin,
      date: localDate,
      serviceId: input.serviceId,
      providerId: input.providerId,
      excludeAppointmentId: input.rescheduledFromId,
    }, tx);
    const slot = free.find((s) => Date.parse(s.startAt) === start.toMillis());
    if (!slot) throw new HttpError(409, "That time is no longer available");

    const patient = await upsertPatient(clinic.id, input.patientPhone, {
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      smsConsent: input.smsConsent,
      callConsent: input.callConsent,
      dateOfBirth: input.dateOfBirth,
      insurance: input.insurance,
      consentSource: input.source,
    }, tx);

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
        patientName: input.patientName?.trim() || [input.firstName, input.lastName].filter(Boolean).join(" ").trim() || null,
        startAt: new Date(slot.startAt),
        endAt: new Date(slot.endAt),
        source: input.source,
        reason: input.reason?.slice(0, 200),
        rescheduledFromId: input.rescheduledFromId,
      })
      .returning();
    return { created, patient };
  });

  const when = speakable(appt.created.startAt, clinic.timezone);
  const sideEffects: Promise<unknown>[] = [
    bookedText(clinic, appt.patient, appt.created).then((text) =>
      sendSms(clinic, appt.patient, text, "BOOKED", { skipConsentCheck: true }),
    ),
  ];
  if (input.source !== "STAFF") {
    sideEffects.push(
      notifyClinic(
        clinic.id,
        "NEW_BOOKING",
        input.rescheduledFromId ? "Appointment rescheduled" : "New appointment booked",
        `${input.rescheduledFromId ? "Rescheduled" : "Booked"} by AI for ${when}. Open the app for details.`,
        `/appointments/${appt.created.id}`,
      ),
    );
  }
  await Promise.all(sideEffects);
  queuePmsPush(clinic, appt.created.id, input.rescheduledFromId);
  return appt.created;
}

export async function cancelOpenTasks(appointmentId: string, tx: Pick<typeof db, "update"> = db) {
  await tx
    .update(schema.outboundTasks)
    .set({ status: "CANCELLED" })
    .where(and(eq(schema.outboundTasks.appointmentId, appointmentId), inArray(schema.outboundTasks.status, ["PENDING"])));
}

export interface OverrideBookInput {
  clinicId: string;
  clinic?: Clinic;
  durationMin?: number;
  patientPhone: string;
  patientName?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  startAt: string;
  serviceId?: string | null;
  providerId?: string | null;
  reason?: string;
  source: "STAFF";
  smsConsent?: boolean;
  callConsent?: boolean;
  dateOfBirth?: string;
  insurance?: string;
  rescheduledFromId?: string;
}

/** Staff-only override booking when booking outside defined slots or capacity. */
export async function bookAppointmentOverride(input: OverrideBookInput): Promise<Appointment> {
  const clinic = input.clinic ?? (await getClinic(input.clinicId));
  const durationMin = input.durationMin ?? (await serviceDuration(clinic, input.serviceId));
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(input.startAt);
  const start = hasZone ? DateTime.fromISO(input.startAt) : DateTime.fromISO(input.startAt, { zone: clinic.timezone });
  if (!start.isValid) throw badRequest("Invalid startAt");

  const startDate = start.toJSDate();
  const endDate = start.plus({ minutes: durationMin }).toJSDate();

  const appt = await db.transaction(async (tx) => {
    const patient = await upsertPatient(clinic.id, input.patientPhone, {
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email,
      smsConsent: input.smsConsent,
      callConsent: input.callConsent,
      dateOfBirth: input.dateOfBirth,
      insurance: input.insurance,
      consentSource: input.source,
    }, tx);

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
        providerId: input.providerId ?? null,
        serviceId: input.serviceId ?? null,
        slotId: null,
        patientName: input.patientName?.trim() || [input.firstName, input.lastName].filter(Boolean).join(" ").trim() || null,
        startAt: startDate,
        endAt: endDate,
        source: input.source,
        reason: input.reason?.slice(0, 200),
        rescheduledFromId: input.rescheduledFromId,
      })
      .returning();
    return { created, patient };
  });

  await bookedText(clinic, appt.patient, appt.created).then((text) =>
    sendSms(clinic, appt.patient, text, "BOOKED", { skipConsentCheck: true }),
  );
  queuePmsPush(clinic, appt.created.id, input.rescheduledFromId);
  return appt.created;
}

/** Staff (or the auto no-show job) marks what happened. Triggers follow-ups. */
export async function setAppointmentStatus(
  clinicId: string,
  appointmentId: string,
  status: "BOOKED" | "CONFIRMED" | "SHOWED" | "NO_SHOW" | "CANCELLED" | "NEEDS_RESCHEDULE",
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

  await cancelOpenTasks(appointmentId);
  if (status === "CANCELLED") queuePmsPush(clinic, appointmentId);
  const now = DateTime.now().setZone(clinic.timezone);
  const f = features(clinic);

  if (status === "NO_SHOW" && clinic.noShowFollowUp && f.noShowCalls) {
    const at = nextCallingTime(now.plus({ minutes: clinic.noShowDelayMinutes }), clinic.callingHoursStart, clinic.callingHoursEnd);
    await db.insert(schema.outboundTasks).values({
      clinicId, patientId: appt.patientId, appointmentId, purpose: "NO_SHOW_REBOOK", channel: "CALL", nextAttemptAt: at.toJSDate(),
    });
  }
  if (status === "SHOWED") {
    await db.update(schema.patients).set({ isNew: false }).where(eq(schema.patients.id, appt.patientId));
    if (clinic.feedbackEnabled && f.feedback) {
      const at = nextCallingTime(now.plus({ minutes: clinic.feedbackDelayMinutes }), clinic.callingHoursStart, clinic.callingHoursEnd);
      await db.insert(schema.outboundTasks).values({
        clinicId, patientId: appt.patientId, appointmentId, purpose: "FEEDBACK", channel: clinic.feedbackChannel, nextAttemptAt: at.toJSDate(),
      });
    }
  }
  return appt;
}
