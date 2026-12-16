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

  const [byStatus, byPmsSync, [{ n: newBookingsByAi }], [{ n: callsHandled }], [{ n: newLeads }], [{ a: avgRating, n: feedbackCount }]] =
    await Promise.all([
      db
        .select({ status: A.status, n: count() })
        .from(A)
        .where(and(eq(A.clinicId, clinicId), gte(A.startAt, from), lt(A.startAt, to)))
        .groupBy(A.status),
      db
        .select({ sync: A.pmsSyncStatus, n: count() })
        .from(A)
        .where(and(eq(A.clinicId, clinicId), gte(A.createdAt, from), lt(A.createdAt, to)))
        .groupBy(A.pmsSyncStatus),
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
  const ps = Object.fromEntries(byPmsSync.filter((r) => r.sync).map((r) => [r.sync!, Number(r.n)])) as Record<string, number>;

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
    pmsAutoSynced: ps.CONFIRMED ?? 0,
    pmsPendingSync: ps.PENDING_SYNC ?? 0,
    pmsFallbackFailed: (ps.FAILED ?? 0) + (ps.TIMED_OUT ?? 0),
    callsHandled: Number(callsHandled),
    newLeads: Number(newLeads),
    feedbackCount: Number(feedbackCount),
    avgRating: avgRating ? Math.round(Number(avgRating) * 10) / 10 : null,
  };
}

/** Totals over a date range for the dashboard charts. */
export async function rangeSummary(clinicId: string, fromISO: string, toISO: string, clinicOverride?: Clinic) {
  const clinic = clinicOverride ?? (await getClinic(clinicId));
  const dates: string[] = [];
  for (
    let d = DateTime.fromISO(fromISO, { zone: clinic.timezone });
    d <= DateTime.fromISO(toISO, { zone: clinic.timezone });
    d = d.plus({ days: 1 })
  ) {
    dates.push(d.toISODate()!);
    if (dates.length > 62) break;
  }
  return Promise.all(dates.map((iso) => dailySummary(clinicId, iso, clinic)));
}
