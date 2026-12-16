// Background jobs: reminders, auto no-show, outbound AI calls / SMS, daily report, data retention.
import crypto from "node:crypto";
import cron from "node-cron";
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { config } from "../config";
import { db, pool, schema } from "../db";
import { audit } from "../lib/audit";
import { formatUsPhone } from "../lib/phone";
import { isWithinLocalWindow, nextCallingTime, parseHHMM, speakable } from "../lib/time";
import { notifyClinic } from "../services/notify";
import { dailySummary } from "../services/reports";
import { setAppointmentStatus } from "../services/scheduling";
import { sendSms } from "../services/sms";
import { retryOrFail, transitionTask } from "../services/tasks";
import { billingAllowsService, features } from "../services/plans";
import { alert, scrub } from "../lib/alerts";
import { billingJob } from "../services/billing";
import { deleteRecording } from "../services/recordings";
import { syncAllPms } from "../services/pms";
import { retryPendingNexhealthWebhooks, runNexhealthMaintenance } from "../services/nexhealth";
import { reminderText } from "../services/smsText";

const running = new Set<string>();
async function once(name: string, fn: () => Promise<void>) {
  if (running.has(name)) return; // previous run still going
  running.add(name);
  const client = await pool.connect().catch(() => null);
  let locked = false;
  try {
    if (client) {
      const res = await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as ok", [`job:${name}`]);
      locked = !!res.rows[0]?.ok;
      if (!locked) return;
    }
    await db.insert(schema.jobRuns).values({ name, startedAt: new Date(), finishedAt: null, error: null })
      .onConflictDoUpdate({ target: schema.jobRuns.name, set: { startedAt: new Date(), finishedAt: null, error: null } }).catch(() => {});
    await fn();
    await db.update(schema.jobRuns).set({ finishedAt: new Date(), error: null }).where(eq(schema.jobRuns.name, name)).catch(() => {});
  } catch (e) {
    console.error(`[job:${name}]`, (e as Error).message);
    await db.update(schema.jobRuns).set({ finishedAt: new Date(), error: scrub((e as Error).message) }).where(eq(schema.jobRuns.name, name)).catch(() => {});
    await alert(`job:${name}`, `Background job "${name}" failed: ${scrub((e as Error).message)}`);
  } finally {
    if (client) {
      if (locked) await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [`job:${name}`]).catch(() => {});
      client.release();
    }
    running.delete(name);
  }
}

/** SMS reminder N hours before the visit (atomic outbox with FOR UPDATE SKIP LOCKED). */
export async function sendReminders() {
  const clinics = await db.query.clinics.findMany({ where: and(eq(schema.clinics.active, true), eq(schema.clinics.smsEnabled, true)) });
  const claimId = crypto.randomUUID();
  for (const clinic of clinics) {
    const claimed = await db.execute(sql`
      UPDATE appointments a
      SET reminder_claim_id = ${claimId}, reminder_claimed_at = now()
      WHERE a.id IN (
        SELECT id FROM appointments
        WHERE clinic_id = ${clinic.id}
          AND status IN ('BOOKED', 'CONFIRMED')
          AND reminder_sent_at IS NULL
          AND reminder_skipped_reason IS NULL
          AND (reminder_claim_id IS NULL OR reminder_claimed_at < now() - interval '10 minutes')
          AND (reminder_next_at IS NULL OR reminder_next_at <= now())
          AND start_at > now() + interval '15 minutes'
          AND start_at <= now() + make_interval(hours => ${clinic.reminderHoursBefore})
        ORDER BY start_at
        FOR UPDATE SKIP LOCKED
        LIMIT 50
      )
      RETURNING *
    `);
    for (const row of claimed.rows as Array<Record<string, any>>) {
      const appt = await db.query.appointments.findFirst({ where: eq(schema.appointments.id, row.id), with: { patient: true } });
      if (!appt || !appt.patient) continue;
      // D3: if booked recently inside reminder window and BOOKED confirmation SMS was already sent, skip duplicate
      const createdRecently = Date.now() - appt.createdAt.getTime() < 2 * 3600_000;
      if (createdRecently) {
        const bookedSms = await db.query.smsMessages.findFirst({
          where: and(
            eq(schema.smsMessages.patientId, appt.patientId),
            eq(schema.smsMessages.purpose, "BOOKED"),
            gte(schema.smsMessages.createdAt, appt.createdAt),
          ),
        });
        if (bookedSms && bookedSms.status !== "failed") {
          await db.update(schema.appointments).set({ reminderSkippedReason: "booked_inside_window", reminderClaimId: null }).where(eq(schema.appointments.id, appt.id));
          continue;
        }
      }
      const r = await sendSms(clinic, appt.patient, await reminderText(clinic, appt.patient, appt), "REMINDER", { appointmentId: appt.id });
      if (r.sent) {
        await db.update(schema.appointments).set({ reminderSentAt: new Date(), reminderClaimId: null }).where(eq(schema.appointments.id, appt.id));
      } else if (r.reason === "Patient opted out" || r.reason === "No SMS consent" || r.reason === "SMS disabled for clinic") {
        await db.update(schema.appointments).set({ reminderSkippedReason: r.reason, reminderClaimId: null }).where(eq(schema.appointments.id, appt.id));
      } else {
        const attempts = (appt.reminderAttempts ?? 0) + 1;
        const backoffs = [5, 15, 60];
        if (attempts >= 3) {
          await db.update(schema.appointments).set({ reminderAttempts: attempts, reminderSkippedReason: "max_attempts_failed", reminderClaimId: null }).where(eq(schema.appointments.id, appt.id));
          await notifyClinic(clinic.id, "SYSTEM", "Reminder text failed", "A scheduled appointment reminder could not be delivered after 3 attempts.", `/appointments/${appt.id}`).catch(() => {});
        } else {
          const nextAt = new Date(Date.now() + (backoffs[attempts - 1] ?? 60) * 60_000);
          await db.update(schema.appointments).set({ reminderAttempts: attempts, reminderNextAt: nextAt, reminderClaimId: null }).where(eq(schema.appointments.id, appt.id));
        }
      }
    }
  }
}

/** Optional: mark unmarked past appointments as NO_SHOW after X minutes (clinic setting). */
export async function autoNoShow() {
  const clinics = await db.query.clinics.findMany({ where: eq(schema.clinics.active, true) });
  for (const clinic of clinics) {
    if (!clinic.autoNoShowAfterMinutes) continue;
    const cutoff = DateTime.now().minus({ minutes: clinic.autoNoShowAfterMinutes }).toJSDate();
    const stale = await db.query.appointments.findMany({
      where: and(
        eq(schema.appointments.clinicId, clinic.id),
        inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
        lt(schema.appointments.startAt, cutoff),
        gte(schema.appointments.startAt, DateTime.now().minus({ days: 2 }).toJSDate()),
      ),
    });
    for (const a of stale) {
      await setAppointmentStatus(clinic.id, a.id, "NO_SHOW");
      await audit(null, { action: "AUTO_NO_SHOW", entity: "appointment", entityId: a.id, clinicId: clinic.id }, "system");
    }
    if (stale.length) {
      await notifyClinic(clinic.id, "NO_SHOW", "No-shows recorded", `${stale.length} appointment(s) were not marked and are now no-shows. The AI will follow up.`, "/appointments");
    }
  }
}

/** Run pending no-show rebooking and feedback tasks (AI call or SMS). */
export async function dispatchOutbound() {
  // Recover tasks stuck "in progress" (voice agent crashed, no hangup callback)
  const stuck = await db.query.outboundTasks.findMany({
    where: and(eq(schema.outboundTasks.status, "IN_PROGRESS"), lt(schema.outboundTasks.updatedAt, new Date(Date.now() - 30 * 60_000))),
  });
  for (const st of stuck) {
    await retryOrFail(st, "timed out", 3600_000);
  }

  const due = await db.query.outboundTasks.findMany({
    where: and(eq(schema.outboundTasks.status, "PENDING"), lte(schema.outboundTasks.nextAttemptAt, new Date())),
    with: { clinic: true, patient: true, appointment: true },
    limit: 20,
  });

  for (const task of due) {
    const { clinic, patient } = task;
    if (task.attempts >= task.maxAttempts) {
      await retryOrFail(task, task.lastError ?? "max attempts reached");
      continue;
    }
    const nowLocal = DateTime.now().setZone(clinic.timezone);
    if (!clinic.active) continue;

    // TCPA / courtesy: only contact patients inside the clinic's calling hours
    if (!isWithinLocalWindow(nowLocal, clinic.callingHoursStart, clinic.callingHoursEnd)) {
      await db.update(schema.outboundTasks)
        .set({ nextAttemptAt: nextCallingTime(nowLocal, clinic.callingHoursStart, clinic.callingHoursEnd).toJSDate() })
        .where(eq(schema.outboundTasks.id, task.id));
      continue;
    }
    // Patient already has something booked in the future? Skip the no-show / recall call.
    if (task.purpose === "NO_SHOW_REBOOK" || task.purpose === "RECALL") {
      const future = await db.query.appointments.findFirst({
        where: and(eq(schema.appointments.patientId, patient.id), gte(schema.appointments.startAt, new Date()), inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"])),
      });
      if (future) {
        await transitionTask(task.id, ["PENDING"], "CANCELLED", { lastError: "already rebooked" });
        continue;
      }
    }

    // Claim the task atomically
    const [claimed] = await db.update(schema.outboundTasks)
      .set({ status: "IN_PROGRESS", attempts: sql`${schema.outboundTasks.attempts} + 1` })
      .where(and(eq(schema.outboundTasks.id, task.id), eq(schema.outboundTasks.status, "PENDING")))
      .returning();
    if (!claimed) continue;

    if (task.channel === "SMS" && clinic.smsOnlyBooked) {
      await transitionTask(task.id, ["IN_PROGRESS"], "CANCELLED", { lastError: "texts only for booked appointments" });
      continue;
    }
    if (task.channel === "SMS") {
      const text = task.purpose === "FEEDBACK"
        ? `Thanks for visiting ${clinic.name}! How was your visit? Reply with a number 1-5 (5 = great) and any comments.`
        : task.purpose === "RECALL"
          ? `${clinic.name}: it's time for your next checkup! Call ${formatUsPhone(clinic.aiPhoneNumber)} any time and our assistant will find you a time.`
          : `${clinic.name}: we missed you today. Call ${formatUsPhone(clinic.aiPhoneNumber)} any time to pick a new time.`;
      const r = await sendSms(clinic, patient, text, task.purpose === "FEEDBACK" ? "FEEDBACK_REQUEST" : task.purpose === "RECALL" ? "RECALL" : "NO_SHOW");
      if (r.sent) await transitionTask(task.id, ["IN_PROGRESS"], "DONE");
      else await retryOrFail(claimed, r.reason ?? "SMS failed");
      continue;
    }

    // CALL channel
    if (!clinic.aiEnabled || !patient.callConsent || patient.callOptOut || !billingAllowsService(clinic)) {
      if (patient.smsConsent && !patient.smsOptOut) {
        await db.update(schema.outboundTasks).set({ status: "PENDING", channel: "SMS", attempts: 0 }).where(eq(schema.outboundTasks.id, task.id));
      } else {
        await transitionTask(task.id, ["IN_PROGRESS"], "CANCELLED", { lastError: "no call/SMS consent" });
      }
      continue;
    }

    if (config.dryRun) {
      console.log(`[outbound:dry-run] would call patient for ${task.purpose} (task ${task.id})`);
      await transitionTask(task.id, ["IN_PROGRESS"], "DONE", { lastError: "dry run" });
      continue;
    }
    try {
      const r = await fetch(`${config.voiceAgentUrl}/outbound/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Internal-Key": config.internalApiKey },
        body: JSON.stringify({ taskId: task.id, to: patient.phone, from: clinic.aiPhoneNumber }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!r.ok) throw new Error(`voice agent ${r.status}`);
    } catch (e) {
      await retryOrFail(claimed, (e as Error).message, 15 * 60_000);
    }
  }
}

/**
 * Recall / reactivation (Growth and Pro): patients whose last visit was more than `recallMonths` ago and who
 * have nothing booked get one AI call (or a text, if they only agreed to texts and the clinic allows such texts).
 * At most `recallDailyLimit` new recalls per clinic per day, and never the same patient twice within 30 days.
 */
export async function recallJob() {
  const clinics = await db.query.clinics.findMany({ where: and(eq(schema.clinics.active, true), eq(schema.clinics.recallEnabled, true)) });
  for (const clinic of clinics) {
    if (!features(clinic).recall || !clinic.aiEnabled || !billingAllowsService(clinic)) continue;
    const now = DateTime.now().setZone(clinic.timezone);
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.outboundTasks).where(and(
      eq(schema.outboundTasks.clinicId, clinic.id), eq(schema.outboundTasks.purpose, "RECALL"),
      gte(schema.outboundTasks.createdAt, now.startOf("day").toJSDate()),
    ));
    let remaining = clinic.recallDailyLimit - n;
    if (remaining <= 0) continue;
    const due = await db.query.patients.findMany({
      where: and(
        eq(schema.patients.clinicId, clinic.id),
        lte(schema.patients.lastVisitAt, now.minus({ months: clinic.recallMonths }).toJSDate()),
        or(isNull(schema.patients.recallLastAt), lt(schema.patients.recallLastAt, now.minus({ days: 30 }).toJSDate())),
        eq(schema.patients.callOptOut, false),
      ),
      orderBy: asc(schema.patients.lastVisitAt),
      limit: remaining * 3,
    });
    for (const p of due) {
      if (remaining <= 0) break;
      const canCall = p.callConsent && !p.callOptOut;
      const canText = p.smsConsent && !p.smsOptOut && !clinic.smsOnlyBooked && clinic.smsEnabled;
      if (!canCall && !canText) continue;
      const booked = await db.query.appointments.findFirst({
        where: and(eq(schema.appointments.patientId, p.id), gte(schema.appointments.startAt, new Date()), inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"])),
      });
      if (booked) continue;
      const open = await db.query.outboundTasks.findFirst({
        where: and(eq(schema.outboundTasks.patientId, p.id), inArray(schema.outboundTasks.status, ["PENDING", "IN_PROGRESS"])),
      });
      if (open) continue;
      await db.insert(schema.outboundTasks).values({
        clinicId: clinic.id, patientId: p.id, purpose: "RECALL", channel: canCall ? "CALL" : "SMS",
        nextAttemptAt: nextCallingTime(now, clinic.callingHoursStart, clinic.callingHoursEnd).toJSDate(),
      });
      await db.update(schema.patients).set({ recallLastAt: new Date() }).where(eq(schema.patients.id, p.id));
      remaining--;
    }
  }
}

/** Push the day's summary to the clinic at its report time. Counts only — no PHI in the push. */
export async function dailyReports() {
  const clinics = await db.query.clinics.findMany({ where: eq(schema.clinics.active, true) });
  for (const clinic of clinics) {
    const now = DateTime.now().setZone(clinic.timezone);
    const today = now.toISODate()!;
    if (clinic.lastDailyReportDate === today) continue;
    if (now < now.set({ ...parseHHMM(clinic.dailyReportTime), second: 0 })) continue;
    const s = await dailySummary(clinic.id, today);
    await db.update(schema.clinics).set({ lastDailyReportDate: today }).where(eq(schema.clinics.id, clinic.id));
    const pmsNote = clinic.pmsType === "NEXHEALTH" ? ` PMS sync: ${s.pmsAutoSynced} confirmed, ${s.pmsFallbackFailed} fallback.` : "";
    await notifyClinic(
      clinic.id,
      "DAILY_REPORT",
      `Daily report — ${now.toFormat("LLL d")}`,
      `${s.showed} came, ${s.noShow} no-show${s.unmarked ? `, ${s.unmarked} not marked` : ""}. AI booked ${s.newBookingsByAi}, handled ${s.callsHandled} calls, ${s.newLeads} new inquiries.${pmsNote}`,
      `/reports?date=${today}`,
    );
  }
}

/** Morning CRM digest: how many follow-ups are due today / overdue (counts only). */
export async function taskDigest() {
  const clinics = await db.query.clinics.findMany({ where: eq(schema.clinics.active, true) });
  for (const clinic of clinics) {
    const now = DateTime.now().setZone(clinic.timezone);
    const today = now.toISODate()!;
    if (clinic.lastTaskDigestDate === today) continue;
    if (now < now.set({ ...parseHHMM(clinic.taskDigestTime), second: 0 })) continue;
    await db.update(schema.clinics).set({ lastTaskDigestDate: today }).where(eq(schema.clinics.id, clinic.id));
    const [t] = await db.select({
      due: sql<number>`count(*) filter (where ${schema.crmTasks.dueAt} <= ${now.endOf("day").toJSDate()})::int`,
      overdue: sql<number>`count(*) filter (where ${schema.crmTasks.dueAt} < ${new Date()})::int`,
    }).from(schema.crmTasks).where(and(eq(schema.crmTasks.clinicId, clinic.id), isNull(schema.crmTasks.doneAt)));
    if (t.due > 0) {
      await notifyClinic(clinic.id, "TASKS", `${t.due} follow-up${t.due === 1 ? "" : "s"} due today`,
        `${t.overdue ? `${t.overdue} overdue. ` : ""}Open the CRM to call back your leads.`, "/crm?tab=Tasks");
    }
  }
}

/** HIPAA minimum necessary: delete transcripts / summaries / SMS bodies after the retention period. */
export async function purgeOldData() {
  const clinics = await db.query.clinics.findMany();
  for (const clinic of clinics) {
    const cutoff = DateTime.now().minus({ days: clinic.retentionDays }).toJSDate();
    await db.update(schema.calls).set({ transcriptEnc: null, summaryEnc: null })
      .where(and(eq(schema.calls.clinicId, clinic.id), lt(schema.calls.startedAt, cutoff)));
    await db.delete(schema.smsMessages).where(and(eq(schema.smsMessages.clinicId, clinic.id), lt(schema.smsMessages.createdAt, cutoff)));
    // Recordings follow the same retention period
    const old = await db.query.calls.findMany({
      where: and(eq(schema.calls.clinicId, clinic.id), lt(schema.calls.startedAt, cutoff), isNotNull(schema.calls.recordingPath)),
      columns: { id: true, recordingPath: true },
    });
    for (const c of old) {
      await deleteRecording(c.recordingPath!);
      await db.update(schema.calls).set({ recordingPath: null, recordingSeconds: null }).where(eq(schema.calls.id, c.id));
    }
  }
  await db.delete(schema.sessions).where(lt(schema.sessions.expiresAt, new Date()));
  // Secure patient links: drop them a week after they expire
  await db.delete(schema.patientLinks).where(lt(schema.patientLinks.expiresAt, DateTime.now().minus({ days: 7 }).toJSDate()));
}

export function startJobs() {
  cron.schedule("* * * * *", () => {
    void once("reminders", sendReminders);
    void once("dispatch", dispatchOutbound);
    void once("dailyReports", dailyReports);
    void once("taskDigest", taskDigest);
    void once("nexWebhookRetry", retryPendingNexhealthWebhooks);
  });
  cron.schedule("*/5 * * * *", () => void once("autoNoShow", autoNoShow));
  cron.schedule("17 3 * * *", () => void once("purge", purgeOldData));
  cron.schedule("*/5 * * * *", () => {
    void once("pmsSync", syncAllPms);
    void once("nexMaintenance", runNexhealthMaintenance);
  });
  cron.schedule("7 * * * *", () => void once("billing", billingJob));
  cron.schedule("23 * * * *", () => void once("recall", recallJob));
  console.log("[jobs] scheduled");
}
