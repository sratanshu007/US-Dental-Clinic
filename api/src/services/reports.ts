import { and, avg, count, eq, gte, lt, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { db, schema } from "../db";
import type { Clinic } from "../db/schema";
import { getClinic } from "./scheduling";

/** Day summary: who came, who didn't, what the AI did. Aggregates only (safe for push). */
export async function dailySummary(clinicId: string, dateISO?: string, clinicOverride?: Clinic) {
  const clinic = clinicOverride ?? (await getClinic(clinicId));
  const tz = clinic.timezone;
  const day = dateISO ? DateTime.fromISO(dateISO, { zone: tz }) : DateTime.now().setZone(tz);
  const from = day.startOf("day").toJSDate();
  const to = day.endOf("day").toJSDate();
  const A = schema.appointments;

  const [byStatus, [{ n: newBookingsByAi }], [{ n: callsHandled }], [{ n: newLeads }], [{ a: avgRating, n: feedbackCount }]] =
    await Promise.all([
      db
        .select({ status: A.status, n: count() })
        .from(A)
        .where(and(eq(A.clinicId, clinicId), gte(A.startAt, from), lt(A.startAt, to)))
        .groupBy(A.status),
      db
        .select({ n: count() })
        .from(A)
        .where(and(eq(A.clinicId, clinicId), gte(A.createdAt, from), lt(A.createdAt, to), sql`${A.source} <> 'STAFF'`)),
      db
        .select({ n: count() })
        .from(schema.calls)
        .where(and(eq(schema.calls.clinicId, clinicId), gte(schema.calls.startedAt, from), lt(schema.calls.startedAt, to))),
      db
        .select({ n: count() })
        .from(schema.leads)
        .where(and(eq(schema.leads.clinicId, clinicId), gte(schema.leads.createdAt, from), lt(schema.leads.createdAt, to))),
      db
        .select({ a: avg(schema.feedback.rating), n: count() })
        .from(schema.feedback)
        .where(and(eq(schema.feedback.clinicId, clinicId), gte(schema.feedback.createdAt, from), lt(schema.feedback.createdAt, to))),
    ]);

  const s = Object.fromEntries(byStatus.map((r) => [r.status, Number(r.n)])) as Record<string, number>;

  const scheduled = (s.BOOKED ?? 0) + (s.CONFIRMED ?? 0) + (s.SHOWED ?? 0) + (s.NO_SHOW ?? 0);
  return {
    date: day.toISODate(),
    scheduled,
    showed: s.SHOWED ?? 0,
    noShow: s.NO_SHOW ?? 0,
    unmarked: (s.BOOKED ?? 0) + (s.CONFIRMED ?? 0),
    cancelled: s.CANCELLED ?? 0,
    rescheduled: s.RESCHEDULED ?? 0,
    newBookingsByAi: Number(newBookingsByAi),
    callsHandled: Number(callsHandled),
    newLeads: Number(newLeads),
    feedbackCount: Number(feedbackCount),
    avgRating: avgRating ? Math.round(Number(avgRating) * 10) / 10 : null,
  };
}

/** Totals over a date range for the dashboard charts (5 grouped SQL queries instead of N*5). */
export async function rangeSummary(clinicId: string, fromISO: string, toISO: string, clinicOverride?: Clinic) {
  const clinic = clinicOverride ?? (await getClinic(clinicId));
  const tz = clinic.timezone;
  const dates: string[] = [];
  for (
    let d = DateTime.fromISO(fromISO, { zone: tz });
    d <= DateTime.fromISO(toISO, { zone: tz });
    d = d.plus({ days: 1 })
  ) {
    dates.push(d.toISODate()!);
    if (dates.length > 62) break;
  }
  if (!dates.length) return [];

  const from = DateTime.fromISO(dates[0], { zone: tz }).startOf("day").toJSDate();
  const to = DateTime.fromISO(dates[dates.length - 1], { zone: tz }).endOf("day").toJSDate();
  const A = schema.appointments;
  const dayOf = (col: any) => sql<string>`to_char((${col} AT TIME ZONE ${tz})::date, 'YYYY-MM-DD')`;

  const [apptsByDayStatus, aiBookingsByDay, callsByDay, leadsByDay, fbByDay] = await Promise.all([
    db.select({ day: dayOf(A.startAt), status: A.status, n: count() }).from(A)
      .where(and(eq(A.clinicId, clinicId), gte(A.startAt, from), lt(A.startAt, to)))
      .groupBy(dayOf(A.startAt), A.status),
    db.select({ day: dayOf(A.createdAt), n: count() }).from(A)
      .where(and(eq(A.clinicId, clinicId), gte(A.createdAt, from), lt(A.createdAt, to), sql`${A.source} <> 'STAFF'`))
      .groupBy(dayOf(A.createdAt)),
    db.select({ day: dayOf(schema.calls.startedAt), n: count() }).from(schema.calls)
      .where(and(eq(schema.calls.clinicId, clinicId), gte(schema.calls.startedAt, from), lt(schema.calls.startedAt, to)))
      .groupBy(dayOf(schema.calls.startedAt)),
    db.select({ day: dayOf(schema.leads.createdAt), n: count() }).from(schema.leads)
      .where(and(eq(schema.leads.clinicId, clinicId), gte(schema.leads.createdAt, from), lt(schema.leads.createdAt, to)))
      .groupBy(dayOf(schema.leads.createdAt)),
    db.select({ day: dayOf(schema.feedback.createdAt), a: avg(schema.feedback.rating), n: count() }).from(schema.feedback)
      .where(and(eq(schema.feedback.clinicId, clinicId), gte(schema.feedback.createdAt, from), lt(schema.feedback.createdAt, to)))
      .groupBy(dayOf(schema.feedback.createdAt)),
  ]);

  const statusMap = new Map<string, Record<string, number>>();
  for (const r of apptsByDayStatus) {
    const m = statusMap.get(r.day) ?? {};
    m[r.status] = Number(r.n);
    statusMap.set(r.day, m);
  }
  const aiMap = new Map(aiBookingsByDay.map((r) => [r.day, Number(r.n)]));
  const callMap = new Map(callsByDay.map((r) => [r.day, Number(r.n)]));
  const leadMap = new Map(leadsByDay.map((r) => [r.day, Number(r.n)]));
  const fbMap = new Map(fbByDay.map((r) => [r.day, { a: r.a, n: Number(r.n) }]));

  return dates.map((iso) => {
    const s = statusMap.get(iso) ?? {};
    const fb = fbMap.get(iso);
    return {
      date: iso,
      scheduled: (s.BOOKED ?? 0) + (s.CONFIRMED ?? 0) + (s.SHOWED ?? 0) + (s.NO_SHOW ?? 0),
      showed: s.SHOWED ?? 0,
      noShow: s.NO_SHOW ?? 0,
      unmarked: (s.BOOKED ?? 0) + (s.CONFIRMED ?? 0),
      cancelled: s.CANCELLED ?? 0,
      rescheduled: s.RESCHEDULED ?? 0,
      newBookingsByAi: aiMap.get(iso) ?? 0,
      callsHandled: callMap.get(iso) ?? 0,
      newLeads: leadMap.get(iso) ?? 0,
      feedbackCount: fb?.n ?? 0,
      avgRating: fb?.a ? Math.round(Number(fb.a) * 10) / 10 : null,
    };
  });
}
