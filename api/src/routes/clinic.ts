// Routes used by the clinic web dashboard and the mobile app.
import bcrypt from "bcryptjs";
import { Router } from "express";
import { and, asc, count, desc, eq, gte, ilike, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { z } from "zod";
import { db, schema } from "../db";
import { audit } from "../lib/audit";
import { decrypt, encrypt } from "../lib/crypto";
import { ah, badRequest, HttpError, notFound } from "../lib/http";
import { normalizeUsPhone } from "../lib/phone";
import { parseCsv } from "../lib/csv";
import { dobHash, normalizeDob } from "../lib/identity";
import { newPassword, passwordProblem } from "../lib/password";
import { revokeAllSessions } from "./auth";
import { planOf } from "../services/plans";
import { readRecording } from "../services/recordings";
import { pushAppointment } from "../services/pms";
import { planView, upgradeMessage } from "../middleware/plan";
import { clinicScope, requireAuth, requireRole } from "../middleware/auth";
import { dailySummary, rangeSummary } from "../services/reports";
import {
  ACTIVE_STATUSES, bookAppointment, findNextSlots, getAvailability, getClinic, setAppointmentStatus, upsertPatient,
} from "../services/scheduling";
import { sendSms } from "../services/sms";
import { publicUser } from "./auth";

export const clinicRouter = Router();
clinicRouter.use(requireAuth);

const ownerOnly = requireRole("CLINIC_OWNER", "SUPER_ADMIN");
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmm = z.string().regex(/^\d{2}:\d{2}$/);

const patientView = (p: typeof schema.patients.$inferSelect) => ({
  id: p.id, phone: p.phone, firstName: p.firstName, lastName: p.lastName, email: p.email, isNew: p.isNew,
  smsConsent: p.smsConsent, callConsent: p.callConsent, smsOptOut: p.smsOptOut, createdAt: p.createdAt,
  callOptOut: p.callOptOut, callConsentAt: p.callConsentAt, callConsentSource: p.callConsentSource,
  dateOfBirth: decrypt(p.dobEnc), insurance: decrypt(p.insuranceEnc), pmsPatNum: p.pmsPatNum, lastVisitAt: p.lastVisitAt,
});

// ---------------- Dashboard ----------------

const callSummaryView = (c: any) => ({
  id: c.id,
  direction: c.direction,
  purpose: c.purpose,
  fromNumber: c.fromNumber,
  toNumber: c.toNumber,
  startedAt: c.startedAt,
  endedAt: c.endedAt,
  durationSec: c.durationSec,
  outcome: c.outcome,
  needsReview: c.needsReview,
  hasRecording: !!c.recordingPath,
  patient: c.patient ? { id: c.patient.id, firstName: c.patient.firstName, lastName: c.patient.lastName } : null,
});

clinicRouter.get("/dashboard", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const clinic = await getClinic(clinicId);
  const now = new Date();
  const tzNow = DateTime.now().setZone(clinic.timezone);
  const todayIso = tzNow.toISODate()!;
  const todayStart = tzNow.startOf("day").toJSDate();
  const todayEnd = tzNow.endOf("day").toJSDate();
  const tomorrow = tzNow.plus({ days: 1 });
  const tomorrowStart = tomorrow.startOf("day").toJSDate();
  const tomorrowEnd = tomorrow.endOf("day").toJSDate();
  const urgentSince = new Date(now.getTime() - 48 * 3600_000);

  const [
    today,
    upcoming,
    [{ n: openLeads }],
    last7,
    [crm],
    [tasks],
    recentCalls,
    todayQueue,
    tomorrowUnconfirmed,
    urgentCalls,
    newLeadsList,
    waitlistRows,
    rawSlots,
  ] = await Promise.all([
    dailySummary(clinicId, todayIso, clinic),
    db.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinicId),
        gte(schema.appointments.startAt, now),
        inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
      ),
      with: { patient: true, provider: true, service: true },
      orderBy: asc(schema.appointments.startAt),
      limit: 8,
    }),
    db
      .select({ n: count() })
      .from(schema.leads)
      .where(and(eq(schema.leads.clinicId, clinicId), eq(schema.leads.status, "NEW"))),
    rangeSummary(
      clinicId,
      tzNow.minus({ days: 6 }).toISODate()!,
      todayIso,
      clinic,
    ),
    db.select({
      pipeline: sql<number>`coalesce(sum(${schema.leads.value}) filter (where ${schema.leads.status} not in ('WON','LOST')),0)::int`,
    }).from(schema.leads).where(eq(schema.leads.clinicId, clinicId)),
    db.select({
      due: sql<number>`count(*) filter (where ${schema.crmTasks.dueAt} <= ${tzNow.endOf("day").toJSDate()})::int`,
      overdue: sql<number>`count(*) filter (where ${schema.crmTasks.dueAt} < ${now})::int`,
    }).from(schema.crmTasks).where(and(eq(schema.crmTasks.clinicId, clinicId), isNull(schema.crmTasks.doneAt))),
    db.query.calls.findMany({
      where: eq(schema.calls.clinicId, clinicId),
      with: { patient: true },
      orderBy: desc(schema.calls.startedAt),
      limit: 6,
    }),
    db.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinicId),
        gte(schema.appointments.startAt, todayStart),
        lt(schema.appointments.startAt, todayEnd),
        inArray(schema.appointments.status, ["BOOKED", "CONFIRMED", "SHOWED", "NO_SHOW"]),
      ),
      with: { patient: true, provider: true, service: true },
      orderBy: asc(schema.appointments.startAt),
    }),
    db.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinicId),
        gte(schema.appointments.startAt, tomorrowStart),
        lt(schema.appointments.startAt, tomorrowEnd),
        eq(schema.appointments.status, "BOOKED"),
      ),
      with: { patient: true, provider: true, service: true },
      orderBy: asc(schema.appointments.startAt),
      limit: 10,
    }),
    db.query.calls.findMany({
      where: and(
        eq(schema.calls.clinicId, clinicId),
        gte(schema.calls.startedAt, urgentSince),
        or(eq(schema.calls.outcome, "TRANSFERRED"), eq(schema.calls.needsReview, true)),
      ),
      with: { patient: true },
      orderBy: desc(schema.calls.startedAt),
      limit: 8,
    }),
    db.query.leads.findMany({
      where: and(eq(schema.leads.clinicId, clinicId), eq(schema.leads.status, "NEW")),
      orderBy: desc(schema.leads.createdAt),
      limit: 8,
    }),
    db.query.waitlist.findMany({
      where: and(eq(schema.waitlist.clinicId, clinicId), inArray(schema.waitlist.status, ["WAITING", "NOTIFIED"])),
      with: { patient: true, service: true },
      orderBy: asc(schema.waitlist.createdAt),
      limit: 8,
    }),
    getAvailability({ clinicId, date: todayIso }).catch(() => []),
  ]);

  const seenTimes = new Set<string>();
  const openTimesToday = [...rawSlots]
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
    .filter((s) => {
      const dt = DateTime.fromISO(s.startAt).setZone(clinic.timezone);
      if (dt.toISODate() !== todayIso || dt.toMillis() < now.getTime()) return false;
      if (seenTimes.has(s.startAt)) return false;
      seenTimes.add(s.startAt);
      return true;
    })
    .slice(0, 12);

  res.json({
    clinic: { id: clinic.id, name: clinic.name, aiPhoneNumber: clinic.aiPhoneNumber, aiEnabled: clinic.aiEnabled, timezone: clinic.timezone, setupCompletedAt: clinic.setupCompletedAt },
    plan: planView(clinic),
    today,
    upcoming: upcoming.map(apptView),
    recentCalls: recentCalls.map(callSummaryView),
    openLeads: Number(openLeads),
    last7,
    crm: { openPipeline: crm.pipeline, tasksDue: tasks.due, tasksOverdue: tasks.overdue },
    todayQueue: todayQueue.map(apptView),
    tomorrowUnconfirmed: tomorrowUnconfirmed.map(apptView),
    urgentCalls: urgentCalls.map((c) => ({ ...callSummaryView(c), summary: decrypt(c.summaryEnc) })),
    newLeadsList: newLeadsList.map((l) => ({
      id: l.id, name: l.name, phone: l.phone, interest: l.interest, source: l.source, createdAt: l.createdAt,
    })),
    waitlistItems: waitlistRows.map((w) => ({
      id: w.id,
      patientId: w.patientId,
      patient: w.patient ? patientView(w.patient) : null,
      serviceId: w.serviceId,
      serviceName: w.service?.name ?? null,
      preferredDate: w.preferredDate,
      notes: w.notes,
      status: w.status,
    })),
    openTimesToday,
  });
}));

// ---------------- Appointments ----------------

const apptView = (a: any) => ({
  id: a.id, startAt: a.startAt, endAt: a.endAt, status: a.status, source: a.source, reason: a.reason,
  confirmedAt: a.confirmedAt, reminderSentAt: a.reminderSentAt,
  pmsSyncStatus: a.pmsSyncStatus ?? null, pmsAppointmentId: a.pmsAppointmentId ?? null,
  pmsForeignId: a.pmsForeignId ?? null, pmsSyncedAt: a.pmsSyncedAt ?? null, pmsError: a.pmsError ?? null,
  patient: a.patient ? patientView(a.patient) : undefined,
  provider: a.provider ? { id: a.provider.id, name: a.provider.name } : null,
  service: a.service ? { id: a.service.id, name: a.service.name } : null,
});

clinicRouter.get("/appointments", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const clinic = await getClinic(clinicId);
  const q = z.object({
    from: dateStr.optional(), to: dateStr.optional(), status: z.string().optional(), providerId: z.string().optional(),
    source: z.enum(["AI", "STAFF"]).optional(), q: z.string().optional(),
  }).parse(req.query);
  const from = DateTime.fromISO(q.from ?? DateTime.now().setZone(clinic.timezone).toISODate()!, { zone: clinic.timezone }).startOf("day");
  const to = DateTime.fromISO(q.to ?? from.toISODate()!, { zone: clinic.timezone }).endOf("day");
  // status=OPEN means "waiting / not marked yet"
  const statuses = q.status?.split(",").flatMap((s) => (s === "OPEN" ? ["BOOKED", "CONFIRMED"] : [s])).filter(Boolean) as any[] | undefined;
  let rows = await db.query.appointments.findMany({
    where: and(
      eq(schema.appointments.clinicId, clinicId),
      gte(schema.appointments.startAt, from.toJSDate()),
      lt(schema.appointments.startAt, to.toJSDate()),
      statuses?.length ? inArray(schema.appointments.status, statuses) : undefined,
      q.providerId ? eq(schema.appointments.providerId, q.providerId) : undefined,
      q.source === "STAFF" ? eq(schema.appointments.source, "STAFF") : q.source === "AI" ? inArray(schema.appointments.source, ["AI_CALL", "AI_OUTBOUND", "SMS"]) : undefined,
    ),
    with: { patient: true, provider: true, service: true },
    orderBy: asc(schema.appointments.startAt),
  });
  const term = q.q?.trim().toLowerCase();
  if (term) {
    const digits = term.replace(/\D/g, "");
    rows = rows.filter((a) =>
      [a.patient.firstName, a.patient.lastName, a.service?.name, a.reason].filter(Boolean).join(" ").toLowerCase().includes(term) ||
      (digits.length >= 3 && a.patient.phone.includes(digits)));
  }
  await audit(req, { action: "LIST_APPOINTMENTS", clinicId, meta: { from: from.toISODate(), to: to.toISODate(), count: rows.length } });
  res.json(rows.map(apptView));
}));

clinicRouter.get("/appointments/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const a = await db.query.appointments.findFirst({
    where: and(eq(schema.appointments.id, req.params.id), eq(schema.appointments.clinicId, clinicId)),
    with: { patient: true, provider: true, service: true },
  });
  if (!a) throw notFound();
  await audit(req, { action: "VIEW_APPOINTMENT", entity: "appointment", entityId: a.id, clinicId });
  res.json(apptView(a));
}));

clinicRouter.get("/availability", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const q = z.object({ date: dateStr, serviceId: z.string().optional(), providerId: z.string().optional() }).parse(req.query);
  try {
    res.json(await getAvailability({ clinicId, ...q }));
  } catch (e) {
    throw new HttpError(502, (e as Error).message);
  }
}));

clinicRouter.post("/appointments", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    phone: z.string(), firstName: z.string().optional(), lastName: z.string().optional(), email: z.string().email().optional(),
    startAt: z.string(), serviceId: z.string().optional(), providerId: z.string().optional(), reason: z.string().max(200).optional(),
    smsConsent: z.boolean().optional(), callConsent: z.boolean().optional(), dateOfBirth: z.string().optional(),
    insurance: z.string().max(200).optional(), waitlistId: z.string().optional(),
  }).parse(req.body);
  if (b.dateOfBirth && !normalizeDob(b.dateOfBirth)) throw badRequest("Invalid date of birth");
  const phone = normalizeUsPhone(b.phone);
  if (!phone) throw badRequest("Invalid phone number");
  const { appointment: appt } = await bookAppointment({ ...b, clinicId, patientPhone: phone, source: "STAFF" });
  if (b.waitlistId) {
    await db.update(schema.waitlist).set({ status: "BOOKED" })
      .where(and(eq(schema.waitlist.id, b.waitlistId), eq(schema.waitlist.clinicId, clinicId)));
  }
  await audit(req, { action: "CREATE_APPOINTMENT", entity: "appointment", entityId: appt.id, clinicId });
  res.status(201).json(appt);
}));

clinicRouter.post("/appointments/:id/reschedule", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const { startAt } = z.object({ startAt: z.string() }).parse(req.body);
  const old = await db.query.appointments.findFirst({
    where: and(eq(schema.appointments.id, req.params.id), eq(schema.appointments.clinicId, clinicId)),
    with: { patient: true },
  });
  if (!old) throw notFound();
  if (["CANCELLED", "RESCHEDULED"].includes(old.status)) {
    throw badRequest("This appointment can no longer be rescheduled.");
  }
  const { appointment: appt } = await bookAppointment({
    clinicId, patientId: old.patientId, patientPhone: old.patient.phone, startAt, serviceId: old.serviceId, providerId: old.providerId,
    reason: old.reason ?? undefined, source: "STAFF", rescheduledFromId: old.id,
  });
  await audit(req, { action: "RESCHEDULE_APPOINTMENT", entity: "appointment", entityId: appt.id, clinicId, meta: { from: old.id } });
  res.json(appt);
}));

clinicRouter.patch("/appointments/:id/status", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const { status } = z.object({ status: z.enum(["BOOKED", "CONFIRMED", "SHOWED", "NO_SHOW", "CANCELLED"]) }).parse(req.body);
  const appt = await setAppointmentStatus(clinicId, req.params.id, status);
  await audit(req, { action: "SET_APPOINTMENT_STATUS", entity: "appointment", entityId: appt.id, clinicId, meta: { status } });
  res.json(appt);
}));

/** Allow any clinic staff member to retry a failed PMS push for their clinic. */
clinicRouter.post("/appointments/:id/retry-pms", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const a = await db.query.appointments.findFirst({
    where: and(eq(schema.appointments.id, req.params.id), eq(schema.appointments.clinicId, clinicId)),
  });
  if (!a) throw notFound();
  try {
    await pushAppointment(clinicId, a.id, a.rescheduledFromId ?? undefined);
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: (e as Error).message });
  }
}));

// ---------------- Patients ----------------

clinicRouter.get("/patients", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const { q, type, consent, upcoming } = z.object({
    q: z.string().optional(), type: z.enum(["new", "existing"]).optional(),
    consent: z.enum(["all", "nosms", "nocall", "optout"]).optional(), upcoming: z.enum(["yes", "no"]).optional(),
  }).parse(req.query);
  const term = q?.trim();
  const digits = term?.replace(/\D/g, "") ?? "";
  const P = schema.patients;
  const upcomingSql = sql`exists (select 1 from appointments a where a.patient_id = ${P.id} and a.start_at > now() and a.status in ('BOOKED','CONFIRMED'))`;
  const rows = await db.query.patients.findMany({
    where: and(
      eq(schema.patients.clinicId, clinicId),
      type === "new" ? eq(P.isNew, true) : type === "existing" ? eq(P.isNew, false) : undefined,
      consent === "all" ? and(eq(P.smsConsent, true), eq(P.callConsent, true)) : consent === "nosms" ? eq(P.smsConsent, false)
        : consent === "nocall" ? eq(P.callConsent, false) : consent === "optout" ? eq(P.smsOptOut, true) : undefined,
      upcoming === "yes" ? upcomingSql : upcoming === "no" ? sql`not ${upcomingSql}` : undefined,
      term
        ? or(
            ilike(schema.patients.firstName, `%${term}%`),
            ilike(schema.patients.lastName, `%${term}%`),
            ilike(sql`trim(coalesce(${schema.patients.firstName}, '') || ' ' || coalesce(${schema.patients.lastName}, ''))`, `%${term}%`),
            ...(digits.length >= 2 ? [ilike(schema.patients.phone, `%${digits}%`)] : []),
          )
        : undefined,
    ),
    orderBy: desc(schema.patients.createdAt),
    limit: 200,
  });
  const ids = rows.map((p) => p.id);
  const next = ids.length
    ? await db.query.appointments.findMany({
        where: and(inArray(schema.appointments.patientId, ids), gte(schema.appointments.startAt, new Date()), inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"])),
        orderBy: asc(schema.appointments.startAt),
      })
    : [];
  await audit(req, { action: "LIST_PATIENTS", clinicId, meta: { count: rows.length, searched: !!term } });
  res.json(rows.map((p) => ({ ...patientView(p), nextAppointmentAt: next.find((a) => a.patientId === p.id)?.startAt ?? null })));
}));

clinicRouter.get("/patients/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const p = await db.query.patients.findFirst({
    where: and(eq(schema.patients.id, req.params.id), eq(schema.patients.clinicId, clinicId)),
    with: {
      appointments: { with: { provider: true, service: true }, orderBy: desc(schema.appointments.startAt), limit: 50 },
      feedback: { orderBy: desc(schema.feedback.createdAt), limit: 20 },
      calls: { orderBy: desc(schema.calls.startedAt), limit: 20 },
    },
  });
  if (!p) throw notFound();
  await audit(req, { action: "VIEW_PATIENT", entity: "patient", entityId: p.id, clinicId });
  res.json({
    ...patientView(p),
    notes: decrypt(p.notesEnc),
    appointments: p.appointments.map(apptView),
    feedback: p.feedback.map((f) => ({ id: f.id, rating: f.rating, comment: decrypt(f.commentEnc), channel: f.channel, createdAt: f.createdAt })),
    calls: p.calls.map((c) => ({ id: c.id, direction: c.direction, purpose: c.purpose, outcome: c.outcome, startedAt: c.startedAt, durationSec: c.durationSec })),
  });
}));

clinicRouter.patch("/patients/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    firstName: z.string().optional(), lastName: z.string().optional(), email: z.string().email().nullable().optional(),
    smsConsent: z.boolean().optional(), callConsent: z.boolean().optional(), smsOptOut: z.boolean().optional(), notes: z.string().nullable().optional(),
    callOptOut: z.boolean().optional(), dateOfBirth: z.string().nullable().optional(), insurance: z.string().max(200).nullable().optional(),
  }).parse(req.body);
  const { notes, dateOfBirth, insurance, ...rest } = b;
  const extra: Partial<typeof schema.patients.$inferInsert> = {};
  if (dateOfBirth !== undefined) {
    // Staff can set or correct the DOB used for the phone identity check
    const dob = dateOfBirth === null ? null : normalizeDob(dateOfBirth);
    if (dateOfBirth !== null && !dob) throw badRequest("Invalid date of birth");
    extra.dobHash = dob ? dobHash(dob) : null;
    extra.dobEnc = dob ? encrypt(dob) : null;
  }
  if (insurance !== undefined) extra.insuranceEnc = encrypt(insurance);
  if (rest.callConsent === true) { extra.callConsentAt = new Date(); extra.callConsentSource = "STAFF"; extra.callOptOut = false; }
  if (rest.callOptOut === true) rest.callConsent = false;
  const [p] = await db
    .update(schema.patients)
    .set({ ...rest, ...extra, ...(notes !== undefined ? { notesEnc: encrypt(notes) } : {}) })
    .where(and(eq(schema.patients.id, req.params.id), eq(schema.patients.clinicId, clinicId)))
    .returning();
  if (!p) throw notFound();
  await audit(req, { action: "UPDATE_PATIENT", entity: "patient", entityId: p.id, clinicId, meta: { fields: Object.keys(b) } });
  res.json(patientView(p));
}));

clinicRouter.post("/patients", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    phone: z.string(), firstName: z.string().optional(), lastName: z.string().optional(), email: z.string().email().optional(),
    smsConsent: z.boolean().optional(), callConsent: z.boolean().optional(),
    dateOfBirth: z.string().optional(), insurance: z.string().max(200).optional(),
  }).parse(req.body);
  if (b.dateOfBirth && !normalizeDob(b.dateOfBirth)) throw badRequest("Invalid date of birth");
  const phone = normalizeUsPhone(b.phone);
  if (!phone) throw badRequest("Invalid phone number");
  const p = await upsertPatient(clinicId, phone, b);
  await audit(req, { action: "CREATE_PATIENT", entity: "patient", entityId: p.id, clinicId });
  res.status(201).json(patientView(p));
}));

// ---------------- Calls ----------------

clinicRouter.get("/calls", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const f = z.object({
    direction: z.enum(["INBOUND", "OUTBOUND"]).optional(), purpose: z.enum(["RECEPTION", "NO_SHOW_REBOOK", "FEEDBACK", "RECALL"]).optional(),
    outcome: z.string().optional(), from: dateStr.optional(), to: dateStr.optional(), q: z.string().optional(),
  }).parse(req.query);
  const clinic = await getClinic(clinicId);
  const C = schema.calls;
  let rows = await db.query.calls.findMany({
    where: and(
      eq(C.clinicId, clinicId),
      f.direction ? eq(C.direction, f.direction) : undefined,
      f.purpose ? eq(C.purpose, f.purpose) : undefined,
      f.outcome ? eq(C.outcome, f.outcome) : undefined,
      f.from ? gte(C.startedAt, DateTime.fromISO(f.from, { zone: clinic.timezone }).startOf("day").toJSDate()) : undefined,
      f.to ? lt(C.startedAt, DateTime.fromISO(f.to, { zone: clinic.timezone }).endOf("day").toJSDate()) : undefined,
    ),
    with: { patient: true },
    orderBy: desc(C.startedAt),
    limit: 500,
  });
  const term = f.q?.trim().toLowerCase();
  if (term) {
    const digits = term.replace(/\D/g, "");
    rows = rows.filter((c) => [c.patient?.firstName, c.patient?.lastName].filter(Boolean).join(" ").toLowerCase().includes(term) ||
      (digits.length >= 3 && (c.fromNumber.includes(digits) || c.toNumber.includes(digits))));
  }
  res.json(rows.map(callSummaryView));
}));

clinicRouter.get("/calls/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const c = await db.query.calls.findFirst({
    where: and(eq(schema.calls.id, req.params.id), eq(schema.calls.clinicId, clinicId)),
    with: { patient: true },
  });
  if (!c) throw notFound();
  await audit(req, { action: "VIEW_CALL", entity: "call", entityId: c.id, clinicId });
  res.json({
    id: c.id, direction: c.direction, purpose: c.purpose, fromNumber: c.fromNumber, toNumber: c.toNumber, startedAt: c.startedAt,
    endedAt: c.endedAt, durationSec: c.durationSec, outcome: c.outcome, appointmentId: c.appointmentId,
    summary: decrypt(c.summaryEnc), transcript: decrypt(c.transcriptEnc),
    patient: c.patient ? patientView(c.patient) : null,
    hasRecording: !!c.recordingPath, recordingSeconds: c.recordingSeconds,
    needsReview: c.needsReview, quality: c.qualityJson,
  });
}));

/** Play a call recording. Every listen is written to the audit log. */
clinicRouter.get("/calls/:id/recording", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const c = await db.query.calls.findFirst({ where: and(eq(schema.calls.id, req.params.id), eq(schema.calls.clinicId, clinicId)) });
  if (!c || !c.recordingPath) throw notFound("No recording for this call");
  const wav = await readRecording(c.recordingPath);
  await audit(req, { action: "PLAY_RECORDING", entity: "call", entityId: c.id, clinicId });
  res.setHeader("Content-Type", "audio/wav");
  res.setHeader("Content-Length", String(wav.length));
  res.send(wav);
}));

// ---------------- Patient import (for recall calls and caller recognition) ----------------

const YES = /^(y|yes|true|1|ok)$/i;

/**
 * Import patients from CSV: first_name, last_name, phone, email, last_visit (YYYY-MM-DD or MM/DD/YYYY), sms_ok, call_ok.
 * Consent columns count only when the owner confirms the clinic already has that consent on file.
 */
clinicRouter.post("/patients/import", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({ csv: z.string().min(1).max(2_000_000), consentConfirmed: z.boolean().default(false) }).parse(req.body);
  let rows: string[][];
  try { rows = parseCsv(b.csv, 5000); } catch (e) { throw badRequest((e as Error).message); }
  if (rows.length < 2) throw badRequest("The file needs a header row and at least one patient.");
  const head = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  const col = (...names: string[]) => head.findIndex((h) => names.includes(h));
  const ix = {
    first: col("first_name", "firstname", "first"), last: col("last_name", "lastname", "last"),
    phone: col("phone", "mobile", "cell", "phone_number"), email: col("email"),
    visit: col("last_visit", "last_visit_date", "lastvisit", "last_seen"), sms: col("sms_ok", "text_ok", "sms_consent"), call: col("call_ok", "call_consent"),
  };
  if (ix.phone < 0) throw badRequest("No phone column found. Use a header row like: first_name,last_name,phone,last_visit,sms_ok,call_ok");
  const clinic = await getClinic(clinicId);
  let created = 0, updated = 0;
  const skipped: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const get = (k: number) => (k >= 0 ? (r[k] ?? "").trim() : "");
    const phone = normalizeUsPhone(get(ix.phone));
    if (!phone) { skipped.push(i + 1); continue; }
    let visit: Date | undefined;
    const v = get(ix.visit);
    if (v) {
      const d = DateTime.fromISO(v, { zone: clinic.timezone }).isValid ? DateTime.fromISO(v, { zone: clinic.timezone }) : DateTime.fromFormat(v, "M/d/yyyy", { zone: clinic.timezone });
      if (d.isValid && d < DateTime.now()) visit = d.toJSDate();
    }
    const existing = await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)) });
    const consent = b.consentConfirmed
      ? { smsConsent: YES.test(get(ix.sms)) || undefined, callConsent: YES.test(get(ix.call)) || undefined, consentSource: "IMPORT" }
      : {};
    const p = await upsertPatient(clinicId, phone, {
      firstName: get(ix.first) || undefined, lastName: get(ix.last) || undefined, email: get(ix.email) || undefined, ...consent,
    });
    if (visit && (!p.lastVisitAt || p.lastVisitAt < visit)) {
      await db.update(schema.patients).set({ lastVisitAt: visit, isNew: false }).where(eq(schema.patients.id, p.id));
    }
    if (existing) updated++; else created++;
  }
  await audit(req, { action: "IMPORT_PATIENTS", clinicId, meta: { created, updated, skipped: skipped.length, consentConfirmed: b.consentConfirmed } });
  res.json({ created, updated, skipped: skipped.length, skippedRows: skipped.slice(0, 50) });
}));

// ---------------- Feedback ----------------

clinicRouter.get("/feedback", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const f = z.object({ rating: z.enum(["low", "high"]).optional(), channel: z.enum(["CALL", "SMS"]).optional(), q: z.string().optional() }).parse(req.query);
  const FB = schema.feedback;
  let rows = await db.query.feedback.findMany({
    where: and(
      eq(FB.clinicId, clinicId),
      f.rating === "low" ? lte(FB.rating, 3) : f.rating === "high" ? gte(FB.rating, 4) : undefined,
      f.channel ? eq(FB.channel, f.channel) : undefined,
    ),
    with: { patient: true },
    orderBy: desc(FB.createdAt),
    limit: 500,
  });
  const term = f.q?.trim().toLowerCase();
  if (term) rows = rows.filter((x) => `${x.patient.firstName ?? ""} ${x.patient.lastName ?? ""} ${decrypt(x.commentEnc) ?? ""}`.toLowerCase().includes(term));
  await audit(req, { action: "LIST_FEEDBACK", clinicId, meta: { count: rows.length } });
  res.json(rows.map((f) => ({
    id: f.id, rating: f.rating, comment: decrypt(f.commentEnc), channel: f.channel, createdAt: f.createdAt, appointmentId: f.appointmentId,
    patient: { id: f.patient.id, firstName: f.patient.firstName, lastName: f.patient.lastName },
  })));
}));

// ---------------- Reports ----------------

clinicRouter.get("/reports/daily", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const { date } = z.object({ date: dateStr.optional() }).parse(req.query);
  const summary = await dailySummary(clinicId, date);
  const clinic = await getClinic(clinicId);
  const day = DateTime.fromISO(summary.date!, { zone: clinic.timezone });
  const rows = await db.query.appointments.findMany({
    where: and(
      eq(schema.appointments.clinicId, clinicId),
      gte(schema.appointments.startAt, day.startOf("day").toJSDate()),
      lt(schema.appointments.startAt, day.endOf("day").toJSDate()),
    ),
    with: { patient: true, provider: true, service: true },
    orderBy: asc(schema.appointments.startAt),
  });
  await audit(req, { action: "VIEW_DAILY_REPORT", clinicId, meta: { date: summary.date } });
  res.json({ summary, appointments: rows.map(apptView) });
}));

clinicRouter.get("/reports/range", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const { from, to } = z.object({ from: dateStr, to: dateStr }).parse(req.query);
  res.json(await rangeSummary(clinicId, from, to));
}));

// ---------------- Notifications ----------------

clinicRouter.get("/notifications", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const f = z.object({ type: z.string().optional(), unread: z.enum(["1"]).optional() }).parse(req.query);
  const rows = await db.query.notifications.findMany({
    where: and(
      eq(schema.notifications.clinicId, clinicId),
      f.type ? eq(schema.notifications.type, f.type) : undefined,
      f.unread ? isNull(schema.notifications.readAt) : undefined,
    ),
    orderBy: desc(schema.notifications.createdAt),
    limit: 200,
  });
  res.json(rows);
}));

clinicRouter.post("/notifications/read-all", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  await db.update(schema.notifications).set({ readAt: new Date() })
    .where(and(eq(schema.notifications.clinicId, clinicId), isNull(schema.notifications.readAt)));
  res.json({ ok: true });
}));

// ---------------- Settings (owner) ----------------

/** Clinic row for the browser: never send secrets (PMS customer key). */
const clinicView = (c: typeof schema.clinics.$inferSelect) => {
  const { pmsCustomerKeyEnc, tenDlcInfo, ...rest } = c; // 10DLC details (EIN) are shown only in the setup wizard
  return { ...rest, pmsConnected: !!pmsCustomerKeyEnc, tenDlcSubmitted: !!tenDlcInfo, features: planOf(c) };
};

clinicRouter.get("/settings", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const clinic = await getClinic(clinicId);
  const providers = await db.query.providers.findMany({ where: eq(schema.providers.clinicId, clinicId), orderBy: asc(schema.providers.name) });
  const services = await db.query.services.findMany({ where: eq(schema.services.clinicId, clinicId), orderBy: asc(schema.services.name) });
  res.json({ clinic: clinicView(clinic), providers, services });
}));

const hoursSchema = z.record(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]), z.array(z.tuple([hhmm, hhmm])));

clinicRouter.patch("/settings", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    name: z.string().min(2).optional(),
    aiPhoneNumber: z.string().min(6).max(30).optional(),
    transferNumber: z.string().nullable().optional(),
    timezone: z.string().optional(),
    address: z.string().nullable().optional(),
    website: z.string().nullable().optional(),
    businessHours: hoursSchema.optional(),
    slotMinutes: z.number().int().min(5).max(120).optional(),
    aiEnabled: z.boolean().optional(),
    aiGreeting: z.string().max(500).nullable().optional(),
    aiExtraInstructions: z.string().max(4000).nullable().optional(),
    insuranceAccepted: z.string().max(2000).nullable().optional(),
    clinicRules: z.string().max(2000).nullable().optional(),
    googleReviewUrl: z.preprocess((v) => (v === "" ? null : v), z.string().url().max(500).refine((u) => u.startsWith("https://"), "Use an https:// link").nullable().optional()),
    recordCalls: z.boolean().optional(),
    missedCallTextBack: z.boolean().optional(),
    recallEnabled: z.boolean().optional(),
    recallMonths: z.number().int().min(3).max(24).optional(),
    recallDailyLimit: z.number().int().min(1).max(200).optional(),
    spanishEnabled: z.boolean().optional(),
    smsEnabled: z.boolean().optional(),
    smsStyle: z.enum(["FULL", "LINK"]).optional(),
    smsOnlyBooked: z.boolean().optional(),
    reminderHoursBefore: z.number().int().min(1).max(168).optional(),
    noShowFollowUp: z.boolean().optional(),
    noShowDelayMinutes: z.number().int().min(0).max(4320).optional(),
    autoNoShowAfterMinutes: z.number().int().min(15).max(1440).nullable().optional(),
    feedbackEnabled: z.boolean().optional(),
    feedbackChannel: z.enum(["CALL", "SMS"]).optional(),
    feedbackDelayMinutes: z.number().int().min(0).max(4320).optional(),
    callingHoursStart: hhmm.optional(),
    callingHoursEnd: hhmm.optional(),
    dailyReportTime: hhmm.optional(),
    taskDigestTime: hhmm.optional(),
    retentionDays: z.number().int().min(7).max(3650).optional(),
  }).parse(req.body);
  if (b.aiPhoneNumber !== undefined) {
    const p = normalizeUsPhone(b.aiPhoneNumber);
    if (!p) throw badRequest("Invalid AI phone number. Use 10 digits or E.164 (e.g. +12105550100 or +91...).");
    const existing = await db.query.clinics.findFirst({ where: eq(schema.clinics.aiPhoneNumber, p), columns: { id: true } });
    if (existing && existing.id !== clinicId) throw new HttpError(409, "That AI phone number is already used by another clinic.");
    b.aiPhoneNumber = p;
  }
  if (b.transferNumber) {
    const t = normalizeUsPhone(b.transferNumber);
    if (!t) throw badRequest("Invalid transfer number");
    b.transferNumber = t;
  }
  if (b.timezone && !DateTime.now().setZone(b.timezone).isValid) throw badRequest("Invalid timezone");
  // Plan limits: features the plan doesn't include can't be switched on
  const plan = planOf(await getClinic(clinicId));
  const gated: Array<[boolean, "recall" | "spanish" | "reviewLinks"]> = [
    [b.recallEnabled === true, "recall"], [b.spanishEnabled === true, "spanish"], [!!b.googleReviewUrl, "reviewLinks"],
  ];
  for (const [on, feature] of gated) {
    if (on && !plan[feature]) throw new HttpError(403, upgradeMessage(feature), { code: "PLAN_UPGRADE", feature });
  }
  const [clinic] = await db.update(schema.clinics).set(b as any).where(eq(schema.clinics.id, clinicId)).returning();
  await audit(req, { action: "UPDATE_SETTINGS", clinicId, meta: { fields: Object.keys(b) } });
  res.json(clinicView(clinic));
}));

clinicRouter.post("/providers", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({ name: z.string().min(1), title: z.string().optional() }).parse(req.body);
  const max = planOf(await getClinic(clinicId)).maxProviders;
  if (max !== null) {
    const [{ n }] = await db.select({ n: count() }).from(schema.providers).where(and(eq(schema.providers.clinicId, clinicId), eq(schema.providers.active, true)));
    if (Number(n) >= max) throw badRequest(`Your plan includes up to ${max} dentists. Upgrade to add more.`);
  }
  const [p] = await db.insert(schema.providers).values({ clinicId, ...b }).returning();
  res.status(201).json(p);
}));

clinicRouter.patch("/providers/:id", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({ name: z.string().optional(), title: z.string().nullable().optional(), active: z.boolean().optional() }).parse(req.body);
  const [p] = await db.update(schema.providers).set(b)
    .where(and(eq(schema.providers.id, req.params.id), eq(schema.providers.clinicId, clinicId))).returning();
  if (!p) throw notFound();
  res.json(p);
}));

clinicRouter.post("/services", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({ name: z.string().min(1), durationMin: z.number().int().min(5).max(480), description: z.string().optional() }).parse(req.body);
  const [s] = await db.insert(schema.services).values({ clinicId, ...b }).returning();
  res.status(201).json(s);
}));

clinicRouter.patch("/services/:id", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    name: z.string().optional(), durationMin: z.number().int().min(5).max(480).optional(),
    description: z.string().nullable().optional(), active: z.boolean().optional(),
  }).parse(req.body);
  const [s] = await db.update(schema.services).set(b)
    .where(and(eq(schema.services.id, req.params.id), eq(schema.services.clinicId, clinicId))).returning();
  if (!s) throw notFound();
  res.json(s);
}));

// ---------------- Team (owner) ----------------

clinicRouter.get("/team", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const rows = await db.query.users.findMany({ where: eq(schema.users.clinicId, clinicId), orderBy: asc(schema.users.name) });
  res.json(rows.map(publicUser).map((u, i) => ({ ...u, active: rows[i].active, lastLoginAt: rows[i].lastLoginAt })));
}));

clinicRouter.post("/team", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    email: z.string().email().max(200), name: z.string().min(1).max(100), password: newPassword, role: z.enum(["CLINIC_OWNER", "CLINIC_STAFF"]),
  }).parse(req.body);
  const weak = passwordProblem(b.password, { email: b.email, name: b.name });
  if (weak) throw badRequest(weak);
  const existing = await db.query.users.findFirst({ where: eq(schema.users.email, b.email.toLowerCase()), columns: { id: true } });
  if (existing) throw new HttpError(409, "That email is already registered.");
  const [u] = await db.insert(schema.users).values({
    clinicId, email: b.email.toLowerCase(), name: b.name, role: b.role, passwordHash: await bcrypt.hash(b.password, 12),
  }).returning();
  await audit(req, { action: "CREATE_USER", entity: "user", entityId: u.id, clinicId });
  res.status(201).json(publicUser(u));
}));

clinicRouter.patch("/team/:id", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({ active: z.boolean().optional(), role: z.enum(["CLINIC_OWNER", "CLINIC_STAFF"]).optional(), name: z.string().optional() }).parse(req.body);
  if (req.params.id === req.user!.id && b.active === false) throw badRequest("You can't disable yourself");
  const [u] = await db.update(schema.users).set(b)
    .where(and(eq(schema.users.id, req.params.id), eq(schema.users.clinicId, clinicId))).returning();
  if (!u) throw notFound();
  // Disabling or changing the role signs the person out everywhere immediately
  if (b.active === false || b.role) await revokeAllSessions(u.id);
  await audit(req, { action: "UPDATE_USER", entity: "user", entityId: u.id, clinicId, meta: b });
  res.json(publicUser(u));
}));

// ---------------- Audit log (owner) ----------------

clinicRouter.get("/audit-logs", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const f = z.object({ actor: z.string().optional(), q: z.string().optional() }).parse(req.query);
  const rows = await db.query.auditLogs.findMany({
    where: and(
      eq(schema.auditLogs.clinicId, clinicId),
      f.actor ? eq(schema.auditLogs.actor, f.actor) : undefined,
      f.q ? ilike(schema.auditLogs.action, `%${f.q.replace(/\s+/g, "_")}%`) : undefined,
    ),
    orderBy: desc(schema.auditLogs.createdAt),
    limit: 500,
  });
  res.json(rows);
}));

// ---------------- Next free slots (used by staff "find a time" button) ----------------

clinicRouter.get("/next-slots", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const q = z.object({ serviceId: z.string().optional(), providerId: z.string().optional(), limit: z.coerce.number().optional() }).parse(req.query);
  res.json(await findNextSlots({ clinicId, ...q }));
}));

// ---------------- Slot Management (Dashboard -> DB -> AI Receptionist) ----------------

function normalizeSlotTime(raw: string): string {
  const s = raw.trim().toUpperCase();
  const m24 = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m24) {
    const h = Number(m24[1]);
    const min = Number(m24[2]);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }
  const m12 = s.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
  if (m12) {
    let h = Number(m12[1]);
    const min = Number(m12[2]);
    if (h >= 1 && h <= 12 && min >= 0 && min <= 59) {
      if (m12[3] === "AM" && h === 12) h = 0;
      else if (m12[3] === "PM" && h !== 12) h += 12;
      return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
    }
  }
  throw badRequest("Invalid time format. Use HH:MM or HH:MM AM/PM (e.g. 09:00 AM).");
}

clinicRouter.get("/slots", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const clinic = await getClinic(clinicId);
  const q = z.object({
    from: dateStr.optional(),
    days: z.coerce.number().int().min(1).max(31).default(7),
  }).parse(req.query);

  const tz = clinic.timezone;
  const startDay = q.from
    ? DateTime.fromISO(q.from, { zone: tz }).startOf("day")
    : DateTime.now().setZone(tz).startOf("day");
  const endDay = startDay.plus({ days: q.days });
  const dates = Array.from({ length: q.days }, (_, i) => startDay.plus({ days: i }).toISODate()!);

  const [slotRows, appts] = await Promise.all([
    db.query.clinicSlots.findMany({
      where: and(
        eq(schema.clinicSlots.clinicId, clinicId),
        inArray(schema.clinicSlots.date, dates),
      ),
      orderBy: [asc(schema.clinicSlots.date), asc(schema.clinicSlots.time)],
    }),
    db.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinicId),
        inArray(schema.appointments.status, [...ACTIVE_STATUSES]),
        lt(schema.appointments.startAt, endDay.toJSDate()),
        gte(schema.appointments.endAt, startDay.toJSDate()),
      ),
      columns: { id: true, startAt: true, endAt: true },
    }),
  ]);

  const days = dates.map((d) => {
    const daySlots = slotRows
      .filter((s) => s.date === d)
      .map((s) => {
        const slotStart = DateTime.fromISO(`${d}T${s.time}`, { zone: tz }).toJSDate();
        const slotEnd = DateTime.fromISO(`${d}T${s.time}`, { zone: tz }).plus({ minutes: clinic.slotMinutes }).toJSDate();
        const bookedCount = appts.filter((a) => a.startAt < slotEnd && slotStart < a.endAt).length;
        const availableCount = s.isOpen ? Math.max(0, s.capacity - bookedCount) : 0;
        return { ...s, bookedCount, availableCount };
      });
    const totalCapacity = daySlots.reduce((sum, s) => sum + (s.isOpen ? s.capacity : 0), 0);
    const bookedCount = daySlots.reduce((sum, s) => sum + s.bookedCount, 0);
    const availableCount = daySlots.reduce((sum, s) => sum + s.availableCount, 0);
    return { date: d, slots: daySlots, totalCapacity, bookedCount, availableCount };
  });

  res.json({ timezone: tz, slotMinutes: clinic.slotMinutes, days });
}));

clinicRouter.post("/slots", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    date: dateStr,
    time: z.string().min(3).max(20),
    capacity: z.coerce.number().int().min(1).max(50).default(2),
    isOpen: z.boolean().default(true),
  }).parse(req.body);

  const time = normalizeSlotTime(b.time);
  const [slot] = await db
    .insert(schema.clinicSlots)
    .values({ clinicId, date: b.date, time, capacity: b.capacity, isOpen: b.isOpen })
    .onConflictDoUpdate({
      target: [schema.clinicSlots.clinicId, schema.clinicSlots.date, schema.clinicSlots.time],
      set: { capacity: b.capacity, isOpen: b.isOpen, updatedAt: new Date() },
    })
    .returning();

  await audit(req, { action: "UPSERT_SLOT", entity: "clinic_slot", entityId: slot.id, clinicId, meta: { date: b.date, time, capacity: b.capacity } });
  res.status(201).json(slot);
}));

clinicRouter.patch("/slots/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    isOpen: z.boolean().optional(),
    capacity: z.coerce.number().int().min(0).max(50).optional(),
    time: z.string().min(3).max(20).optional(),
  }).parse(req.body);

  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (b.isOpen !== undefined) patch.isOpen = b.isOpen;
  if (b.capacity !== undefined) patch.capacity = b.capacity;
  if (b.time !== undefined) patch.time = normalizeSlotTime(b.time);

  const [slot] = await db
    .update(schema.clinicSlots)
    .set(patch)
    .where(and(eq(schema.clinicSlots.id, req.params.id), eq(schema.clinicSlots.clinicId, clinicId)))
    .returning();
  if (!slot) throw notFound("Slot not found");
  res.json(slot);
}));

clinicRouter.post("/slots/bulk", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    date: dateStr,
    action: z.enum(["open_all", "close_all", "set_capacity"]),
    capacity: z.coerce.number().int().min(1).max(50).optional(),
  }).parse(req.body);

  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (b.action === "open_all") set.isOpen = true;
  else if (b.action === "close_all") set.isOpen = false;
  else {
    if (b.capacity == null) throw badRequest("capacity is required");
    set.capacity = b.capacity;
  }

  const updated = await db
    .update(schema.clinicSlots)
    .set(set)
    .where(and(eq(schema.clinicSlots.clinicId, clinicId), eq(schema.clinicSlots.date, b.date)))
    .returning();
  res.json({ updated: updated.length });
}));

clinicRouter.delete("/slots/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const [deleted] = await db
    .delete(schema.clinicSlots)
    .where(and(eq(schema.clinicSlots.id, req.params.id), eq(schema.clinicSlots.clinicId, clinicId)))
    .returning();
  if (!deleted) throw notFound("Slot not found");
  res.json({ ok: true });
}));

// ---------------- Doctor / Clinic Time Blocks ----------------

clinicRouter.get("/blocks", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const clinic = await getClinic(clinicId);
  const q = z.object({ from: dateStr.optional(), to: dateStr.optional() }).parse(req.query);
  const where = [eq(schema.providerBlocks.clinicId, clinicId)];
  if (q.from) where.push(gte(schema.providerBlocks.endAt, DateTime.fromISO(q.from, { zone: clinic.timezone }).startOf("day").toJSDate()));
  if (q.to) where.push(lte(schema.providerBlocks.startAt, DateTime.fromISO(q.to, { zone: clinic.timezone }).endOf("day").toJSDate()));
  const rows = await db.query.providerBlocks.findMany({
    where: and(...where),
    with: { provider: true },
    orderBy: asc(schema.providerBlocks.startAt),
  });
  res.json(rows.map((r) => ({
    id: r.id, providerId: r.providerId, providerName: r.provider?.name ?? "All dentists",
    startAt: r.startAt, endAt: r.endAt, reason: r.reason ?? "Blocked",
  })));
}));

clinicRouter.post("/blocks", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const clinic = await getClinic(clinicId);
  const b = z.object({
    providerId: z.string().nullable().optional(),
    date: dateStr,
    startTime: hhmm,
    endTime: hhmm,
    reason: z.string().max(120).optional(),
  }).parse(req.body);
  const startAt = DateTime.fromISO(`${b.date}T${b.startTime}`, { zone: clinic.timezone });
  const endAt = DateTime.fromISO(`${b.date}T${b.endTime}`, { zone: clinic.timezone });
  if (!startAt.isValid || !endAt.isValid || endAt <= startAt) throw badRequest("End time must be after start time");
  const [row] = await db.insert(schema.providerBlocks).values({
    clinicId, providerId: b.providerId || null, startAt: startAt.toJSDate(), endAt: endAt.toJSDate(), reason: b.reason?.trim() || "Blocked",
  }).returning();
  await audit(req, { action: "CREATE_BLOCK", entity: "provider_block", entityId: row.id, clinicId });
  res.status(201).json(row);
}));

clinicRouter.delete("/blocks/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const [deleted] = await db
    .delete(schema.providerBlocks)
    .where(and(eq(schema.providerBlocks.id, req.params.id), eq(schema.providerBlocks.clinicId, clinicId)))
    .returning();
  if (!deleted) throw notFound("Block not found");
  res.json({ ok: true });
}));

// ---------------- Waitlist ----------------

clinicRouter.get("/waitlist", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const rows = await db.query.waitlist.findMany({
    where: and(eq(schema.waitlist.clinicId, clinicId), inArray(schema.waitlist.status, ["WAITING", "NOTIFIED"])),
    with: { patient: true, service: true },
    orderBy: asc(schema.waitlist.createdAt),
    limit: 100,
  });
  res.json(rows.map((r) => ({
    id: r.id,
    patientId: r.patientId,
    patient: r.patient ? patientView(r.patient) : null,
    serviceId: r.serviceId,
    serviceName: r.service?.name ?? null,
    preferredDate: r.preferredDate,
    notes: r.notes,
    status: r.status,
    createdAt: r.createdAt,
  })));
}));

clinicRouter.post("/waitlist", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    phone: z.string(),
    firstName: z.string().min(1).max(80),
    lastName: z.string().max(80).optional(),
    serviceId: z.string().nullable().optional(),
    preferredDate: dateStr.nullable().optional(),
    notes: z.string().max(200).optional(),
  }).parse(req.body);
  const phone = normalizeUsPhone(b.phone);
  if (!phone) throw badRequest("Invalid US phone number");
  const patient = await upsertPatient(clinicId, phone, { firstName: b.firstName.trim(), lastName: b.lastName?.trim(), smsConsent: true });
  const [row] = await db.insert(schema.waitlist).values({
    clinicId, patientId: patient.id, serviceId: b.serviceId || null,
    preferredDate: b.preferredDate || null, notes: b.notes?.trim() || null,
  }).returning();
  res.status(201).json(row);
}));

clinicRouter.patch("/waitlist/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({ status: z.enum(["WAITING", "NOTIFIED", "BOOKED"]) }).parse(req.body);
  const [row] = await db.update(schema.waitlist).set({ status: b.status })
    .where(and(eq(schema.waitlist.id, req.params.id), eq(schema.waitlist.clinicId, clinicId))).returning();
  if (!row) throw notFound("Waitlist entry not found");
  res.json(row);
}));

clinicRouter.delete("/waitlist/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const [deleted] = await db.delete(schema.waitlist)
    .where(and(eq(schema.waitlist.id, req.params.id), eq(schema.waitlist.clinicId, clinicId))).returning();
  if (!deleted) throw notFound("Waitlist entry not found");
  res.json({ ok: true });
}));

// ---------------- Two-Way SMS Inbox ----------------

clinicRouter.get("/sms", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const rows = await db.query.smsMessages.findMany({
    where: eq(schema.smsMessages.clinicId, clinicId),
    orderBy: desc(schema.smsMessages.createdAt),
    limit: 300,
  });
  const patientIds = [...new Set(rows.map((r) => r.patientId).filter((x): x is string => !!x))];
  const patientRows = patientIds.length
    ? await db.query.patients.findMany({ where: and(eq(schema.patients.clinicId, clinicId), inArray(schema.patients.id, patientIds)) })
    : [];
  const pMap = new Map(patientRows.map((p) => [p.id, patientView(p)]));

  const threads = new Map<string, { patientId: string; patient: ReturnType<typeof patientView> | null; phone: string; lastAt: Date; messages: any[] }>();
  for (const r of rows) {
    const phone = r.direction === "IN" ? r.fromNumber : r.toNumber;
    const key = r.patientId ?? phone;
    let t = threads.get(key);
    if (!t) {
      t = { patientId: r.patientId ?? "", patient: r.patientId ? (pMap.get(r.patientId) ?? null) : null, phone, lastAt: r.createdAt, messages: [] };
      threads.set(key, t);
    }
    t.messages.push({
      id: r.id, direction: r.direction, body: decrypt(r.bodyEnc) ?? "", purpose: r.purpose, status: r.status, createdAt: r.createdAt,
    });
  }
  const out = [...threads.values()].map((t) => ({ ...t, messages: t.messages.reverse() }));
  await audit(req, { action: "LIST_SMS", clinicId, meta: { count: rows.length } });
  res.json(out);
}));

clinicRouter.post("/sms", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const clinic = await getClinic(clinicId);
  const b = z.object({ patientId: z.string(), text: z.string().trim().min(1).max(600) }).parse(req.body);
  const patient = await db.query.patients.findFirst({
    where: and(eq(schema.patients.id, b.patientId), eq(schema.patients.clinicId, clinicId)),
  });
  if (!patient) throw notFound("Patient not found");
  const r = await sendSms(clinic, patient, b.text, "REPLY", { skipConsentCheck: true });
  if (!r.sent) throw badRequest(r.reason ?? "Could not send text");
  await audit(req, { action: "SEND_SMS", entity: "patient", entityId: patient.id, clinicId });
  res.status(201).json({ ok: true });
}));
