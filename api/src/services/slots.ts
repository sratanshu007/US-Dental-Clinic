import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { db, schema } from "../db";
import type { Appointment, Clinic, Patient } from "../db/schema";
import { badRequest, HttpError, notFound } from "../lib/http";
import { speakable } from "../lib/time";
import { notifyClinic } from "./notify";
import { queuePmsPush } from "./pmsQueue";
import { cancelOpenTasks, getClinic, type Q, upsertPatient } from "./scheduling";
import { sendSms } from "./sms";
import { bookedText } from "./smsText";

/** Appointment statuses that occupy a capacity seat on a slot. */
export const SLOT_OCCUPYING_STATUSES = ["BOOKED", "CONFIRMED", "SHOWED", "NO_SHOW"] as const;

export interface SlotBookingSummary {
  id: string;
  patientId: string;
  patientName: string;
  source: string;
  status: string;
  startAt: string;
}

export interface SlotView {
  id: string;
  clinicId: string;
  date: string;
  time: string;
  timeLabel: string;
  when: string;
  startAt: string;
  endAt: string;
  capacity: number;
  booked: number;
  left: number;
  isOpen: boolean;
  isPast: boolean;
  status: "available" | "full" | "closed";
  bookings: SlotBookingSummary[];
}

export interface DaySummary {
  date: string;
  label: string;
  dayShort: string;
  dateShort: string;
  totalSlots: number;
  totalCapacity: number;
  booked: number;
  left: number;
}

export interface AvailableSlotItem {
  slot_id: string;
  date: string;
  time: string;
  time_label: string;
  when: string;
  left: number;
}

export type SlotBookResult =
  | {
      ok: true;
      appointment: Appointment;
      patient: Patient;
      slot: AvailableSlotItem;
      when: string;
    }
  | {
      ok: false;
      error: "slot_full" | "slot_not_found";
      reason?: "full" | "closed" | "past" | "not_found";
      message: string;
      booked?: number;
      capacity?: number;
      isOpen?: boolean;
      alternatives: AvailableSlotItem[];
    };

export function clinicTodayISO(tz: string, now = new Date()): string {
  return DateTime.fromJSDate(now, { zone: tz }).toISODate()!;
}

export function normalizeDateISO(raw: string, tz: string): string {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw badRequest("Date must be in YYYY-MM-DD format.");
  }
  const dt = DateTime.fromISO(trimmed, { zone: tz });
  if (!dt.isValid || dt.toISODate() !== trimmed) {
    throw badRequest("Invalid calendar date.");
  }
  return trimmed;
}

export function normalizeTimeHHMM(raw: string): string {
  const m = raw.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) {
    throw badRequest("Time must be in HH:MM format (for example, 09:30 or 14:00).");
  }
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw badRequest("Time must be a valid 24-hour time between 00:00 and 23:59.");
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export const toDbTime = (hhmm: string) => `${hhmm}:00`;
export const fromDbTime = (t: string) => t.slice(0, 5);

export function slotLocalDateTime(slotDate: string, hhmm: string, tz: string): DateTime {
  return DateTime.fromISO(`${slotDate}T${hhmm}:00`, { zone: tz });
}

function formatTimeLabel(dt: DateTime): string {
  return dt.toFormat("h:mm a");
}

function computeStatus(isOpen: boolean, left: number): "available" | "full" | "closed" {
  if (!isOpen) return "closed";
  if (left <= 0) return "full";
  return "available";
}

function validateCreateDateAndTime(clinic: Clinic, slotDate: string, hhmm: string, now = new Date()) {
  const tz = clinic.timezone;
  const windowDays = Math.max(1, Math.min(30, clinic.slotWindowDays ?? 7));
  const today = DateTime.fromJSDate(now, { zone: tz }).startOf("day");
  const maxDay = today.plus({ days: windowDays - 1 });
  const todayISO = today.toISODate()!;
  const maxISO = maxDay.toISODate()!;

  if (slotDate < todayISO) {
    throw badRequest(`Cannot add slots in the past. Choose ${todayISO} or later.`);
  }
  if (slotDate > maxISO) {
    throw badRequest(`Date must be within the next ${windowDays} days (through ${maxISO}). Adjust the range in Settings if needed.`);
  }

  const startDt = slotLocalDateTime(slotDate, hhmm, tz);
  if (!startDt.isValid) {
    throw badRequest("Invalid slot date or time for clinic timezone.");
  }
  if (startDt.toJSDate() <= now) {
    throw badRequest("This time has already passed today. Choose a future time.");
  }
  return startDt;
}

async function serviceDurationMin(clinic: Clinic, serviceId?: string | null, q: Q = db): Promise<number> {
  if (!serviceId) return clinic.slotMinutes;
  const svc = await q.query.services.findFirst({
    where: and(eq(schema.services.id, serviceId), eq(schema.services.clinicId, clinic.id)),
  });
  if (!svc) throw badRequest("Unknown service");
  return svc.durationMin;
}

async function loadSlotsWithBookings(
  clinic: Clinic,
  fromDate: string,
  toDate: string,
  q: Q = db,
  now = new Date(),
): Promise<SlotView[]> {
  const slotRows = await q.query.slots.findMany({
    where: and(
      eq(schema.slots.clinicId, clinic.id),
      gte(schema.slots.slotDate, fromDate),
      lte(schema.slots.slotDate, toDate),
    ),
    orderBy: [asc(schema.slots.slotDate), asc(schema.slots.startTime)],
  });
  if (!slotRows.length) return [];

  const slotIds = slotRows.map((s) => s.id);
  const appts = await q.query.appointments.findMany({
    where: and(
      eq(schema.appointments.clinicId, clinic.id),
      inArray(schema.appointments.slotId, slotIds),
      inArray(schema.appointments.status, [...SLOT_OCCUPYING_STATUSES]),
    ),
    with: { patient: true },
    orderBy: [asc(schema.appointments.createdAt)],
  });

  const bySlot = new Map<string, SlotBookingSummary[]>();
  for (const a of appts) {
    if (!a.slotId) continue;
    const list = bySlot.get(a.slotId) ?? [];
    const name =
      a.patientName?.trim() ||
      (a.patient ? [a.patient.firstName, a.patient.lastName].filter(Boolean).join(" ").trim() || a.patient.phone : "Patient");
    list.push({
      id: a.id,
      patientId: a.patientId,
      patientName: name,
      source: a.source,
      status: a.status,
      startAt: a.startAt.toISOString(),
    });
    bySlot.set(a.slotId, list);
  }

  const tz = clinic.timezone;
  const dur = clinic.slotMinutes || 30;

  return slotRows.map((s) => {
    const hhmm = fromDbTime(s.startTime);
    const startDt = slotLocalDateTime(s.slotDate, hhmm, tz);
    const endDt = startDt.plus({ minutes: dur });
    const bookings = bySlot.get(s.id) ?? [];
    const booked = bookings.length;
    const left = s.isOpen ? Math.max(0, s.capacity - booked) : 0;
    const startJs = startDt.toJSDate();
    return {
      id: s.id,
      clinicId: s.clinicId,
      date: s.slotDate,
      time: hhmm,
      timeLabel: formatTimeLabel(startDt),
      when: speakable(startJs, tz),
      startAt: startJs.toISOString(),
      endAt: endDt.toJSDate().toISOString(),
      capacity: s.capacity,
      booked,
      left,
      isOpen: s.isOpen,
      isPast: startJs <= now,
      status: computeStatus(s.isOpen, left),
      bookings,
    };
  });
}

function buildAiPreview(dateISO: string, tz: string, daySlots: SlotView[]) {
  const openFuture = daySlots.filter((s) => s.isOpen && !s.isPast && s.left > 0);
  const dateLabel = DateTime.fromISO(dateISO, { zone: tz }).toFormat("cccc, LLLL d");
  const sampleTimes = openFuture.slice(0, 3).map((s) => s.timeLabel);

  let sampleSentence: string;
  if (sampleTimes.length === 0) {
    sampleSentence = `I don't have any open times left on ${dateLabel}. Would you like me to check another day?`;
  } else if (sampleTimes.length === 1) {
    sampleSentence = `I have an opening on ${dateLabel} at ${sampleTimes[0]}. Would that work for you?`;
  } else if (sampleTimes.length === 2) {
    sampleSentence = `I have openings on ${dateLabel} at ${sampleTimes[0]} or ${sampleTimes[1]}. Which time works better for you?`;
  } else {
    sampleSentence = `I have openings on ${dateLabel} at ${sampleTimes[0]}, ${sampleTimes[1]}, or ${sampleTimes[2]}. Which time works best for you?`;
  }

  return {
    slots: openFuture.map((s) => ({
      slot_id: s.id,
      time: s.time,
      time_label: s.timeLabel,
      left: s.left,
    })),
    sampleSentence,
  };
}

export async function getSlotsPageData(clinicId: string, requestedDate?: string) {
  const clinic = await getClinic(clinicId);
  const tz = clinic.timezone;
  const now = new Date();
  const windowDays = Math.max(1, Math.min(30, clinic.slotWindowDays ?? 7));
  const todayDt = DateTime.fromJSDate(now, { zone: tz }).startOf("day");
  const todayISO = todayDt.toISODate()!;
  const maxISO = todayDt.plus({ days: windowDays - 1 }).toISODate()!;

  const selectedDate = requestedDate
    ? normalizeDateISO(requestedDate, tz)
    : todayISO;

  // Query cover both the window tabs and the requested selectedDate if outside it.
  const queryFrom = selectedDate < todayISO ? selectedDate : todayISO;
  const queryTo = selectedDate > maxISO ? selectedDate : maxISO;
  const allSlots = await loadSlotsWithBookings(clinic, queryFrom, queryTo, db, now);

  const slotsByDate = new Map<string, SlotView[]>();
  for (const s of allSlots) {
    const arr = slotsByDate.get(s.date) ?? [];
    arr.push(s);
    slotsByDate.set(s.date, arr);
  }

  const days: DaySummary[] = [];
  for (let i = 0; i < windowDays; i++) {
    const d = todayDt.plus({ days: i });
    const iso = d.toISODate()!;
    const dayList = slotsByDate.get(iso) ?? [];
    const totalCapacity = dayList.reduce((acc, s) => acc + s.capacity, 0);
    const booked = dayList.reduce((acc, s) => acc + s.booked, 0);
    const left = dayList.reduce((acc, s) => acc + s.left, 0);
    days.push({
      date: iso,
      label: i === 0 ? "Today" : i === 1 ? "Tomorrow" : d.toFormat("ccc, MMM d"),
      dayShort: i === 0 ? "Today" : d.toFormat("ccc"),
      dateShort: d.toFormat("MMM d"),
      totalSlots: dayList.length,
      totalCapacity,
      booked,
      left,
    });
  }

  const selectedSlots = slotsByDate.get(selectedDate) ?? [];
  const stats = {
    slots: selectedSlots.length,
    capacity: selectedSlots.reduce((acc, s) => acc + s.capacity, 0),
    booked: selectedSlots.reduce((acc, s) => acc + s.booked, 0),
    available: selectedSlots.reduce((acc, s) => acc + s.left, 0),
  };

  return {
    clinic: { id: clinic.id, name: clinic.name, timezone: clinic.timezone, slotMinutes: clinic.slotMinutes },
    today: todayISO,
    maxDate: maxISO,
    windowDays,
    date: selectedDate,
    days,
    stats,
    slots: selectedSlots,
    aiPreview: buildAiPreview(selectedDate, tz, selectedSlots),
  };
}

export async function createSlot(
  clinicId: string,
  input: { date: string; time: string; capacity: number; isOpen?: boolean },
): Promise<SlotView> {
  const clinic = await getClinic(clinicId);
  const slotDate = normalizeDateISO(input.date, clinic.timezone);
  const hhmm = normalizeTimeHHMM(input.time);
  const capacity = Number(input.capacity);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 20) {
    throw badRequest("Patients allowed must be a whole number between 1 and 20.");
  }

  validateCreateDateAndTime(clinic, slotDate, hhmm);

  const dbTime = toDbTime(hhmm);
  const existing = await db.query.slots.findFirst({
    where: and(
      eq(schema.slots.clinicId, clinic.id),
      eq(schema.slots.slotDate, slotDate),
      eq(schema.slots.startTime, dbTime),
    ),
  });
  if (existing) {
    throw new HttpError(409, `A slot already exists on ${slotDate} at ${hhmm}. Edit that slot instead.`);
  }

  try {
    const [created] = await db
      .insert(schema.slots)
      .values({
        clinicId: clinic.id,
        slotDate,
        startTime: dbTime,
        capacity,
        isOpen: input.isOpen ?? true,
      })
      .returning();

    const loaded = await loadSlotsWithBookings(clinic, slotDate, slotDate);
    return loaded.find((s) => s.id === created.id)!;
  } catch (err: any) {
    if (err?.code === "23505") {
      throw new HttpError(409, `A slot already exists on ${slotDate} at ${hhmm}. Edit that slot instead.`);
    }
    throw err;
  }
}

export async function updateSlot(
  clinicId: string,
  slotId: string,
  patch: { capacity?: number; isOpen?: boolean },
): Promise<SlotView> {
  const clinic = await getClinic(clinicId);
  if (patch.capacity !== undefined && (!Number.isInteger(patch.capacity) || patch.capacity < 1 || patch.capacity > 20)) {
    throw badRequest("Patients allowed must be a whole number between 1 and 20.");
  }
  if (patch.capacity === undefined && patch.isOpen === undefined) {
    throw badRequest("Provide capacity or isOpen to update.");
  }

  const updatedDate = await db.transaction(async (tx) => {
    const locked = await tx.execute(sql`
      SELECT id, clinic_id, slot_date::text AS slot_date, start_time::text AS start_time, capacity, is_open
      FROM slots
      WHERE id = ${slotId} AND clinic_id = ${clinic.id}
      FOR UPDATE
    `);
    const row = locked.rows[0] as { id: string; slot_date: string; start_time: string; capacity: number; is_open: boolean } | undefined;
    if (!row) throw notFound("Slot not found");

    const countRows = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.appointments)
      .where(
        and(
          eq(schema.appointments.slotId, slotId),
          inArray(schema.appointments.status, [...SLOT_OCCUPYING_STATUSES]),
        ),
      );
    const booked = Number(countRows[0]?.n ?? 0);

    if (patch.capacity !== undefined && patch.capacity < booked) {
      throw new HttpError(
        409,
        `Cannot lower patients allowed to ${patch.capacity}: ${booked} patient${booked === 1 ? " is" : "s are"} already booked at ${fromDbTime(row.start_time)}. Cancel or reschedule an appointment first.`,
      );
    }

    await tx
      .update(schema.slots)
      .set({
        ...(patch.capacity !== undefined ? { capacity: patch.capacity } : {}),
        ...(patch.isOpen !== undefined ? { isOpen: patch.isOpen } : {}),
      })
      .where(eq(schema.slots.id, slotId));

    return row.slot_date;
  });

  const loaded = await loadSlotsWithBookings(clinic, updatedDate, updatedDate);
  const slot = loaded.find((s) => s.id === slotId);
  if (!slot) throw notFound("Slot not found");
  return slot;
}

export async function bulkUpdateSlots(
  clinicId: string,
  input: { date: string; action: "open_all" | "close_all" | "set_capacity"; capacity?: number },
): Promise<{ updated: number; slots: SlotView[] }> {
  const clinic = await getClinic(clinicId);
  const slotDate = normalizeDateISO(input.date, clinic.timezone);

  if (input.action === "set_capacity") {
    if (input.capacity === undefined || !Number.isInteger(input.capacity) || input.capacity < 1 || input.capacity > 20) {
      throw badRequest("Patients allowed must be a whole number between 1 and 20.");
    }
  }

  const updated = await db.transaction(async (tx) => {
    const locked = await tx.execute(sql`
      SELECT id, start_time::text AS start_time
      FROM slots
      WHERE clinic_id = ${clinic.id} AND slot_date = ${slotDate}::date
      ORDER BY start_time ASC
      FOR UPDATE
    `);
    const rows = locked.rows as Array<{ id: string; start_time: string }>;
    if (!rows.length) return 0;

    const slotIds = rows.map((r) => r.id);

    if (input.action === "open_all" || input.action === "close_all") {
      await tx
        .update(schema.slots)
        .set({ isOpen: input.action === "open_all" })
        .where(and(eq(schema.slots.clinicId, clinic.id), eq(schema.slots.slotDate, slotDate)));
      return rows.length;
    }

    // set_capacity: ensure no slot drops below its booked count
    const counts = await tx
      .select({
        slotId: schema.appointments.slotId,
        n: sql<number>`count(*)::int`,
      })
      .from(schema.appointments)
      .where(
        and(
          inArray(schema.appointments.slotId, slotIds),
          inArray(schema.appointments.status, [...SLOT_OCCUPYING_STATUSES]),
        ),
      )
      .groupBy(schema.appointments.slotId);

    const countMap = new Map<string, number>();
    for (const c of counts) {
      if (c.slotId) countMap.set(c.slotId, Number(c.n));
    }

    const conflicts: string[] = [];
    for (const r of rows) {
      const b = countMap.get(r.id) ?? 0;
      if (b > input.capacity!) {
        const dt = slotLocalDateTime(slotDate, fromDbTime(r.start_time), clinic.timezone);
        conflicts.push(`${formatTimeLabel(dt)} (${b} booked)`);
      }
    }
    if (conflicts.length) {
      throw new HttpError(
        409,
        `Cannot set every slot to ${input.capacity}: ${conflicts.join(", ")} already exceed${conflicts.length === 1 ? "s" : ""} that count.`,
      );
    }

    await tx
      .update(schema.slots)
      .set({ capacity: input.capacity! })
      .where(and(eq(schema.slots.clinicId, clinic.id), eq(schema.slots.slotDate, slotDate)));
    return rows.length;
  });

  const slots = await loadSlotsWithBookings(clinic, slotDate, slotDate);
  return { updated, slots };
}

export async function deleteSlot(
  clinicId: string,
  slotId: string,
  opts?: { confirm?: boolean },
): Promise<{ deleted: true; affectedAppointments: number }> {
  const clinic = await getClinic(clinicId);

  const outcome = await db.transaction(async (tx) => {
    const locked = await tx.execute(sql`
      SELECT id, slot_date::text AS slot_date, start_time::text AS start_time
      FROM slots
      WHERE id = ${slotId} AND clinic_id = ${clinic.id}
      FOR UPDATE
    `);
    const row = locked.rows[0] as { id: string; slot_date: string; start_time: string } | undefined;
    if (!row) throw notFound("Slot not found");

    const occupying = await tx.query.appointments.findMany({
      where: and(
        eq(schema.appointments.slotId, slotId),
        eq(schema.appointments.clinicId, clinic.id),
        inArray(schema.appointments.status, [...SLOT_OCCUPYING_STATUSES]),
      ),
      columns: { id: true, startAt: true },
    });

    if (occupying.length > 0 && !opts?.confirm) {
      throw new HttpError(
        409,
        `This slot has ${occupying.length} booked appointment${occupying.length === 1 ? "" : "s"}. Confirm deletion to mark them "Needs reschedule" and alert staff.`,
        { requiresConfirm: true, bookedCount: occupying.length },
      );
    }

    if (occupying.length > 0) {
      const ids = occupying.map((a) => a.id);
      await tx
        .update(schema.appointments)
        .set({ status: "NEEDS_RESCHEDULE", statusChangedAt: new Date(), slotId: null })
        .where(inArray(schema.appointments.id, ids));
      for (const a of occupying) {
        await cancelOpenTasks(a.id, tx);
      }
    }

    // Clear slot reference from any historical (cancelled/rescheduled) linked appointments before delete
    await tx
      .update(schema.appointments)
      .set({ slotId: null })
      .where(eq(schema.appointments.slotId, slotId));

    await tx.delete(schema.slots).where(eq(schema.slots.id, slotId));

    return { slotDate: row.slot_date, startTime: row.start_time, affectedCount: occupying.length };
  });

  if (outcome.affectedCount > 0) {
    const dt = slotLocalDateTime(outcome.slotDate, fromDbTime(outcome.startTime), clinic.timezone);
    const dateLabel = dt.toFormat("ccc, LLL d");
    const timeLabel = formatTimeLabel(dt);
    await notifyClinic(
      clinic.id,
      "SLOT_DELETED",
      "Slot deleted — appointments need reschedule",
      `${outcome.affectedCount} appointment${outcome.affectedCount === 1 ? "" : "s"} on ${dateLabel} at ${timeLabel} were marked Needs reschedule.`,
      "/appointments?status=NEEDS_RESCHEDULE",
    );
  }

  return { deleted: true, affectedAppointments: outcome.affectedCount };
}

function matchesPartOfDay(hhmm: string, partOfDay?: "morning" | "afternoon" | "evening" | "any"): boolean {
  if (!partOfDay || partOfDay === "any") return true;
  const hour = Number(hhmm.slice(0, 2));
  if (partOfDay === "morning") return hour < 12;
  if (partOfDay === "afternoon") return hour >= 12 && hour < 17;
  return hour >= 17;
}

async function queryAvailableSlots(
  clinic: Clinic,
  opts: { date?: string; partOfDay?: "morning" | "afternoon" | "evening" | "any"; limit?: number; excludeSlotId?: string; preferDate?: string; now?: Date },
  q: Q = db,
): Promise<{ slots: AvailableSlotItem[]; otherDates: string[] }> {
  const tz = clinic.timezone;
  const now = opts.now ?? new Date();
  const todayDt = DateTime.fromJSDate(now, { zone: tz }).startOf("day");
  const todayISO = todayDt.toISODate()!;
  const windowDays = Math.max(1, Math.min(30, clinic.slotWindowDays ?? 7));
  const maxISO = todayDt.plus({ days: windowDays - 1 }).toISODate()!;

  let fromDate = todayISO;
  let toDate = maxISO;
  if (opts.date) {
    const target = normalizeDateISO(opts.date, tz);
    if (target < todayISO) {
      // Requested past date: return no slots on that date, plus upcoming dates with availability
      const upcoming = await loadSlotsWithBookings(clinic, todayISO, maxISO, q, now);
      const otherDates = Array.from(
        new Set(upcoming.filter((s) => s.isOpen && !s.isPast && s.left > 0).map((s) => s.date)),
      ).slice(0, 3);
      return { slots: [], otherDates };
    }
    fromDate = todayISO;
    toDate = target > maxISO ? target : maxISO;
  }

  const allSlots = await loadSlotsWithBookings(clinic, fromDate, toDate, q, now);
  const openFuture = allSlots.filter(
    (s) => s.isOpen && !s.isPast && s.left > 0 && s.id !== opts.excludeSlotId,
  );
  const openMatchingPart = openFuture.filter((s) => matchesPartOfDay(s.time, opts.partOfDay));

  const matching = opts.date ? openMatchingPart.filter((s) => s.date === opts.date) : openMatchingPart;

  let ordered = matching;
  if (!opts.date && opts.preferDate) {
    const sameDay = matching.filter((s) => s.date === opts.preferDate);
    const otherDays = matching.filter((s) => s.date !== opts.preferDate);
    ordered = [...sameDay, ...otherDays];
  }

  const limited = opts.limit ? ordered.slice(0, opts.limit) : ordered;
  const otherDates = Array.from(
    new Set(openFuture.filter((s) => !opts.date || s.date !== opts.date).map((s) => s.date)),
  ).slice(0, 3);

  return {
    slots: limited.map((s) => ({
      slot_id: s.id,
      date: s.date,
      time: s.time,
      time_label: s.timeLabel,
      when: s.when,
      left: s.left,
    })),
    otherDates,
  };
}

/**
 * AI tool helper: returns ONLY future, open slots from the database with left > 0, sorted by date & time.
 */
export async function getAvailableSlots(
  clinicId: string,
  opts?: { date?: string; partOfDay?: "morning" | "afternoon" | "evening" | "any"; limit?: number },
): Promise<{
  ok: true;
  date: string | null;
  partOfDay: string;
  timezone: string;
  slots: AvailableSlotItem[];
  otherDates: string[];
  other_day_slots?: AvailableSlotItem[];
  message?: string;
}> {
  const clinic = await getClinic(clinicId);
  const tz = clinic.timezone;
  const cleanDate = opts?.date?.trim() ? normalizeDateISO(opts.date, tz) : undefined;
  const partOfDay = opts?.partOfDay ?? "any";
  const limit = opts?.limit ?? (cleanDate ? undefined : 12);
  const { slots, otherDates } = await queryAvailableSlots(clinic, {
    date: cleanDate,
    partOfDay,
    limit,
  });

  if (slots.length === 0) {
    const altPartRes = partOfDay !== "any"
      ? await queryAvailableSlots(clinic, { partOfDay, limit: 3 })
      : { slots: [], otherDates: [] };
    const nextRes = altPartRes.slots.length > 0
      ? altPartRes
      : await queryAvailableSlots(clinic, { date: cleanDate, limit: 3 });
    const fallbackAll = nextRes.slots.length > 0
      ? nextRes
      : await queryAvailableSlots(clinic, { limit: 3 });

    return {
      ok: true,
      date: cleanDate ?? null,
      partOfDay,
      timezone: tz,
      slots: [],
      otherDates: fallbackAll.otherDates.length ? fallbackAll.otherDates : otherDates,
      other_day_slots: fallbackAll.slots,
      message: fallbackAll.slots.length
        ? cleanDate
          ? `No ${partOfDay !== "any" ? `${partOfDay} ` : ""}open slots left on ${cleanDate}. Alternative upcoming open slots are listed in other_day_slots.`
          : `No ${partOfDay} slots available right now. Upcoming open slots at other times are listed in other_day_slots.`
        : `No open slots are available${cleanDate ? ` on ${cleanDate}` : ""} or upcoming days right now.`,
    };
  }

  return {
    ok: true,
    date: cleanDate ?? null,
    partOfDay,
    timezone: tz,
    slots,
    otherDates,
  };
}

export interface BookSlotInput {
  clinicId: string;
  clinic?: Clinic;
  slotId: string;
  patientPhone: string;
  patientName?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  serviceId?: string | null;
  providerId?: string | null;
  reason?: string;
  source: "AI_CALL" | "AI_OUTBOUND" | "SMS" | "STAFF";
  smsConsent?: boolean;
  callConsent?: boolean;
  dateOfBirth?: string;
  insurance?: string;
  rescheduledFromId?: string;
  keepRescheduledStatus?: boolean;
  override?: boolean;
}

/**
 * Book a specific manual slot inside a PostgreSQL transaction using FOR UPDATE row locking
 * so simultaneous calls/requests can never overbook a slot.
 */
export async function bookSlot(input: BookSlotInput): Promise<SlotBookResult> {
  const clinic = input.clinic ?? (await getClinic(input.clinicId));
  const tz = clinic.timezone;

  const txResult = await db.transaction(async (tx): Promise<
    | { ok: false; error: "slot_full" | "slot_not_found"; reason: "full" | "closed" | "past" | "not_found"; message: string; booked?: number; capacity?: number; isOpen?: boolean; alternatives: AvailableSlotItem[] }
    | { ok: true; appointment: Appointment; patient: Patient; slot: AvailableSlotItem; when: string }
  > => {
    const locked = await tx.execute(sql`
      SELECT id, clinic_id, slot_date::text AS slot_date, start_time::text AS start_time, capacity, is_open
      FROM slots
      WHERE id = ${input.slotId} AND clinic_id = ${clinic.id}
      FOR UPDATE
    `);
    const row = locked.rows[0] as
      | { id: string; clinic_id: string; slot_date: string; start_time: string; capacity: number; is_open: boolean }
      | undefined;

    if (!row) {
      const { slots: alts } = await queryAvailableSlots(clinic, { limit: 3, excludeSlotId: input.slotId }, tx);
      return {
        ok: false,
        error: "slot_not_found",
        reason: "not_found",
        message: "That slot no longer exists. Offer an alternative time.",
        alternatives: alts,
      };
    }

    const hhmm = fromDbTime(row.start_time);
    const startDt = slotLocalDateTime(row.slot_date, hhmm, tz);
    const now = new Date();
    const isPast = startDt.toJSDate() <= now;

    const countRows = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.appointments)
      .where(
        and(
          eq(schema.appointments.slotId, row.id),
          inArray(schema.appointments.status, [...SLOT_OCCUPYING_STATUSES]),
          input.rescheduledFromId ? sql`${schema.appointments.id} <> ${input.rescheduledFromId}` : undefined,
        ),
      );
    const booked = Number(countRows[0]?.n ?? 0);

    if (!input.override && (!row.is_open || isPast || booked >= row.capacity)) {
      const reason = !row.is_open ? "closed" : isPast ? "past" : "full";
      const { slots: alternatives } = await queryAvailableSlots(
        clinic,
        { limit: 3, excludeSlotId: row.id, preferDate: row.slot_date, now },
        tx,
      );
      return {
        ok: false,
        error: "slot_full",
        reason,
        message:
          reason === "closed"
            ? "That slot is closed."
            : reason === "past"
              ? "That slot time has already passed."
              : "That slot just filled up.",
        booked,
        capacity: row.capacity,
        isOpen: row.is_open,
        alternatives,
      };
    }

    const durationMin = await serviceDurationMin(clinic, input.serviceId, tx);
    const patient = await upsertPatient(
      clinic.id,
      input.patientPhone,
      {
        firstName: input.firstName,
        lastName: input.lastName,
        email: input.email,
        smsConsent: input.smsConsent,
        callConsent: input.callConsent,
        dateOfBirth: input.dateOfBirth,
        insurance: input.insurance,
        consentSource: input.source,
      },
      tx,
    );

    if (input.rescheduledFromId) {
      if (!input.keepRescheduledStatus) {
        await tx
          .update(schema.appointments)
          .set({ status: "RESCHEDULED", statusChangedAt: new Date() })
          .where(
            and(
              eq(schema.appointments.id, input.rescheduledFromId),
              eq(schema.appointments.clinicId, clinic.id),
            ),
          );
      }
      await cancelOpenTasks(input.rescheduledFromId, tx);
    }

    const startJs = startDt.toJSDate();
    const endJs = startDt.plus({ minutes: durationMin }).toJSDate();
    const displayPatientName =
      input.patientName?.trim() ||
      [input.firstName, input.lastName].filter(Boolean).join(" ").trim() ||
      null;
    const [created] = await tx
      .insert(schema.appointments)
      .values({
        clinicId: clinic.id,
        patientId: patient.id,
        providerId: input.providerId ?? null,
        serviceId: input.serviceId ?? null,
        slotId: row.id,
        patientName: displayPatientName,
        startAt: startJs,
        endAt: endJs,
        source: input.source,
        reason: input.reason?.slice(0, 200),
        rescheduledFromId: input.rescheduledFromId,
      })
      .returning();

    const when = speakable(created.startAt, tz);
    const newLeft = row.is_open ? Math.max(0, row.capacity - (booked + 1)) : 0;

    return {
      ok: true,
      appointment: created,
      patient,
      when,
      slot: {
        slot_id: row.id,
        date: row.slot_date,
        time: hhmm,
        time_label: formatTimeLabel(startDt),
        when,
        left: newLeft,
      },
    };
  });

  if (!txResult.ok) return txResult;

  const sideEffects: Promise<unknown>[] = [
    bookedText(clinic, txResult.patient, txResult.appointment).then((text) =>
      sendSms(clinic, txResult.patient, text, "BOOKED", { skipConsentCheck: true }),
    ),
  ];
  if (input.source !== "STAFF") {
    const title = input.rescheduledFromId
      ? (input.keepRescheduledStatus ? "No-show appointment rebooked" : "Appointment rescheduled")
      : "New appointment booked";
    const body = input.rescheduledFromId
      ? `${input.keepRescheduledStatus ? "Rebooked" : "Rescheduled"} by AI for ${txResult.when}. Open the app for details.`
      : `Booked by AI for ${txResult.when}. Open the app for details.`;
    sideEffects.push(
      notifyClinic(
        clinic.id,
        "NEW_BOOKING",
        title,
        body,
        `/appointments/${txResult.appointment.id}`,
      ),
    );
  }
  await Promise.all(sideEffects);
  queuePmsPush(clinic, txResult.appointment.id, input.rescheduledFromId);

  return txResult;
}
