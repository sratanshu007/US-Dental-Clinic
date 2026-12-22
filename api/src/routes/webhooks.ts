// Plivo webhooks: incoming SMS replies (confirm, opt-out, feedback) and delivery reports.
import { Router, type Request } from "express";
import crypto from "node:crypto";
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import { validateV3Signature } from "../lib/plivo";
import { config } from "../config";
import { db, schema } from "../db";
import { audit } from "../lib/audit";
import { encrypt, safeEqual } from "../lib/crypto";
import { processNexhealthWebhookEvent } from "../services/nexhealth";
import { ah, HttpError } from "../lib/http";
import { formatUsPhone, normalizeUsPhone } from "../lib/phone";
import { speakable } from "../lib/time";
import { requestReschedule } from "../services/crm";
import { notifyClinic } from "../services/notify";
import { findPatientForPhone, setAppointmentStatus } from "../services/scheduling";
import { maybeAskForReview } from "../services/reviews";
import { sendSms } from "../services/sms";

export const webhookRouter = Router();

async function verifyPlivo(req: Request): Promise<boolean> {
  const allowBypass =
    process.env.ALLOW_UNSIGNED_WEBHOOKS === "true" &&
    config.env !== "production" &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(config.publicApiUrl);
  if (allowBypass) return true;
  if (!config.plivo.authToken) throw new HttpError(401, "Plivo auth token not configured");
  const sig = req.headers["x-plivo-signature-v3"] as string | undefined;
  const nonce = req.headers["x-plivo-signature-v3-nonce"] as string | undefined;
  if (!sig || !nonce) throw new HttpError(401, "Missing Plivo signature");
  const url = `${config.publicApiUrl}${req.originalUrl}`;
  const ok = validateV3Signature(req.method, url, nonce, config.plivo.authToken, sig, (req.body ?? {}) as Record<string, string>);
  if (!ok) throw new HttpError(401, "Bad Plivo signature");
  const [inserted] = await db.insert(schema.webhookNonces).values({ nonce }).onConflictDoNothing().returning({ nonce: schema.webhookNonces.nonce });
  return !!inserted; // false = replayed nonce -> caller returns 200 with no side effects
}

const STOP_WORDS = ["STOP", "STOPALL", "UNSUBSCRIBE", "END", "QUIT", "OPTOUT", "REVOKE", "CANCEL"];
const CANCEL_WORDS = ["CANCEL", "CANCEL APPOINTMENT", "CANCEL MY APPOINTMENT"];
const START_WORDS = ["START", "UNSTOP", "YES START", "SUBSCRIBE"];
const CONFIRM_WORDS = ["C", "CONFIRM", "CONFIRMED", "YES", "Y"];
const RESCHEDULE_WORDS = ["R", "RESCHEDULE", "CHANGE"];

webhookRouter.post("/plivo/sms", ah(async (req, res) => {
  if (!(await verifyPlivo(req))) return res.status(200).send("ok");
  const from = normalizeUsPhone(req.body.From);
  const to = normalizeUsPhone(req.body.To);
  const text = String(req.body.Text ?? "").trim();
  if (!from || !to) return res.status(200).send("ignored");

  const clinic = await db.query.clinics.findFirst({ where: eq(schema.clinics.aiPhoneNumber, to) });
  if (!clinic) return res.status(200).send("ignored");
  const lookup = await findPatientForPhone(clinic.id, from, {});
  const patient = lookup.kind === "match" ? lookup.patient : lookup.kind === "ambiguous" ? lookup.candidates[0] : null;

  const inserted = await db.insert(schema.smsMessages).values({
    clinicId: clinic.id, patientId: patient?.id ?? null, direction: "IN", fromNumber: from, toNumber: to,
    bodyEnc: encrypt(text)!, purpose: "REPLY", providerMessageId: req.body.MessageUUID ?? null, status: "received",
  }).onConflictDoNothing().returning({ id: schema.smsMessages.id });
  if (!inserted.length) return res.status(200).send("ok");
  const word = text.toUpperCase().replace(/[^A-Z0-9 ]/g, "").trim();

  if (STOP_WORDS.includes(word)) {
    // C-5: opt out ALL patients sharing this phone within the clinic, and stop automated calls too (even if unknown sender)
    await db.insert(schema.phoneOptouts).values([
      { clinicId: clinic.id, phone: from, channel: "SMS" },
      { clinicId: clinic.id, phone: from, channel: "CALL" },
    ]).onConflictDoNothing();
    if (patient) {
      await db.update(schema.patients).set({ smsOptOut: true, callOptOut: true, callConsent: false })
        .where(and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, from)));
      const phonePatients = await db.query.patients.findMany({
        where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, from)),
        columns: { id: true },
      });
      const ids = phonePatients.map((x) => x.id);
      if (ids.length) {
        await db.update(schema.outboundTasks).set({ status: "CANCELLED", lastError: "phone opted out via SMS STOP" })
          .where(and(inArray(schema.outboundTasks.patientId, ids), eq(schema.outboundTasks.status, "PENDING")));
      }
      await db.insert(schema.consentEvents).values({
        clinicId: clinic.id, patientId: patient.id, phone: from, channel: "SMS", action: "REVOKE", source: "SMS_STOP", textShown: text,
      });
      await audit(null, { action: "SMS_OPT_OUT", entity: "patient", entityId: patient.id, clinicId: clinic.id }, "plivo");
      await sendSms(clinic, { ...patient, smsOptOut: true }, `${clinic.name}: you're unsubscribed and won't get more texts. Reply START to resubscribe.`, "OPT_OUT", { skipConsentCheck: true });
    } else {
      await db.insert(schema.consentEvents).values({
        clinicId: clinic.id, patientId: null, phone: from, channel: "SMS", action: "REVOKE", source: "SMS_STOP", textShown: text,
      });
      await audit(null, { action: "SMS_OPT_OUT", entity: "phone", clinicId: clinic.id }, "plivo");
    }
    return res.status(200).send("ok");
  }
  if (!patient) return res.status(200).send("ok");
  if (START_WORDS.includes(word)) {
    await db.delete(schema.phoneOptouts).where(and(
      eq(schema.phoneOptouts.clinicId, clinic.id), eq(schema.phoneOptouts.phone, from), eq(schema.phoneOptouts.channel, "SMS"),
    ));
    const [p] = await db.update(schema.patients).set({ smsOptOut: false, smsConsent: true })
      .where(and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, from))).returning();
    await db.insert(schema.consentEvents).values({
      clinicId: clinic.id, patientId: patient.id, phone: from, channel: "SMS", action: "GRANT", source: "SMS_START", textShown: text,
    });
    await audit(null, { action: "SMS_OPT_IN", entity: "patient", entityId: patient.id, clinicId: clinic.id }, "plivo");
    await sendSms(clinic, p ?? patient, `${clinic.name}: you're subscribed to appointment texts again.`, "REPLY");
    return res.status(200).send("ok");
  }
  if (word === "HELP" || word === "INFO") {
    await sendSms(clinic, patient, `${clinic.name} appointment texts. Call ${formatUsPhone(clinic.aiPhoneNumber)} for help. Reply STOP to opt out.`, "REPLY", { skipConsentCheck: true });
    return res.status(200).send("ok");
  }

  const upcoming = await db.query.appointments.findFirst({
    where: and(
      eq(schema.appointments.clinicId, clinic.id),
      eq(schema.appointments.patientId, patient.id),
      gte(schema.appointments.startAt, new Date()),
      inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
    ),
    orderBy: asc(schema.appointments.startAt),
  });

  if (CONFIRM_WORDS.includes(word) && upcoming) {
    await setAppointmentStatus(clinic.id, upcoming.id, "CONFIRMED");
    await sendSms(clinic, patient, clinic.smsStyle === "LINK" ? "Thanks! You're confirmed. See you soon." : `Thanks! You're confirmed for ${speakable(upcoming.startAt, clinic.timezone)}.`, "CONFIRMED", { skipConsentCheck: true });
    return res.status(200).send("ok");
  }

  if (RESCHEDULE_WORDS.includes(word)) {
    await requestReschedule(clinic.id, { ...patient, phone: from }, "SMS");
    await notifyClinic(clinic.id, "NEW_LEAD", "Reschedule request", "A patient asked to reschedule by text. Open the CRM to follow up.", "/crm");
    await sendSms(clinic, patient, `No problem. Call us any time at ${formatUsPhone(clinic.aiPhoneNumber)} and our assistant will find a new time.`, "REPLY", { skipConsentCheck: true });
    return res.status(200).send("ok");
  }

  if (CANCEL_WORDS.includes(word) || /\bCANCEL\b.*\b(APPOINTMENT|VISIT|BOOKING|IT)\b/.test(word)) {
    await notifyClinic(clinic.id, "SMS", "Cancel request", "A patient asked to cancel their appointment by text. Open Messages or Appointments to follow up.", "/messages");
    await sendSms(clinic, patient, `Got it. Call us at ${formatUsPhone(clinic.aiPhoneNumber)} or reply here and our team will cancel or reschedule your visit.`, "REPLY", { skipConsentCheck: true });
    return res.status(200).send("ok");
  }

  // Feedback reply: a digit 1-5 (optionally followed by a comment) after a feedback request text
  const recentFeedbackAsk = await db.query.smsMessages.findFirst({
    where: and(
      eq(schema.smsMessages.clinicId, clinic.id),
      eq(schema.smsMessages.patientId, patient.id),
      eq(schema.smsMessages.purpose, "FEEDBACK_REQUEST"),
      gte(schema.smsMessages.createdAt, new Date(Date.now() - 3 * 86400_000)),
    ),
    orderBy: desc(schema.smsMessages.createdAt),
  });
  const m = text.match(/^\s*([1-5])\b\s*[-:,.]?\s*(.*)$/s);
  if (recentFeedbackAsk && m) {
    const rating = Number(m[1]);
    const lastSeen = await db.query.appointments.findFirst({
      where: and(eq(schema.appointments.patientId, patient.id), eq(schema.appointments.status, "SHOWED")),
      orderBy: desc(schema.appointments.startAt),
    });
    await db.insert(schema.feedback).values({
      clinicId: clinic.id, patientId: patient.id, appointmentId: lastSeen?.id, rating, commentEnc: encrypt(m[2] || null), channel: "SMS",
    });
    if (rating <= 3) await notifyClinic(clinic.id, "FEEDBACK", "Low feedback score", `A patient rated their visit ${rating}/5 by text.`, "/feedback");
    // 4-5 stars + a review link set: the review request doubles as the thank-you
    const asked = await maybeAskForReview(clinic, patient.id, rating);
    if (!asked) await sendSms(clinic, patient, "Thank you for your feedback!", "REPLY", { skipConsentCheck: true });
    return res.status(200).send("ok");
  }

  // Anything else: hand to staff
  await notifyClinic(clinic.id, "SMS", "New text message", "A patient sent a text. Open the app to read it.", "/notifications");
  res.status(200).send("ok");
}));

webhookRouter.post("/plivo/sms-status", ah(async (req, res) => {
  if (!(await verifyPlivo(req))) return res.status(200).send("ok");
  const id = req.body.MessageUUID as string | undefined;
  const status = req.body.Status as string | undefined;
  if (id && status) {
    await db.update(schema.smsMessages).set({ status }).where(eq(schema.smsMessages.providerMessageId, id));
  }
  res.status(200).send("ok");
}));

// ---------------- NexHealth webhooks (appointment_insertion.complete / .failed / .timed_out) ----------------

export function verifyNexhealthSignature(raw: Buffer, headerSig: string | undefined): boolean {
  const secret = config.nexhealth.webhookSecret;
  if (!secret) {
    const allowUnsigned =
      process.env.ALLOW_UNSIGNED_WEBHOOKS === "true" &&
      config.env !== "production" &&
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(config.publicApiUrl);
    return allowUnsigned;
  }
  if (!headerSig) return false;
  const clean = headerSig.replace(/^sha256=/i, "").trim();
  const expectedHex = crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const expectedB64 = crypto.createHmac("sha256", secret).update(raw).digest("base64");
  return safeEqual(clean.toLowerCase(), expectedHex) || safeEqual(clean, expectedB64);
}

export function computeNexhealthEventKey(raw: Buffer, body: any): string {
  const eventName = String(body?.event ?? body?.event_name ?? body?.type ?? "unknown");
  const apptData = body?.data?.appointment ?? body?.data?.appt ?? body?.data ?? {};
  const externalId = apptData?.id ? String(apptData.id) : "";
  const updatedStamp = String(apptData?.updated_at ?? body?.timestamp ?? "");
  return crypto
    .createHash("sha256")
    .update(`${eventName}:${externalId || "none"}:${updatedStamp || crypto.createHash("sha1").update(raw).digest("hex")}`)
    .digest("hex");
}

webhookRouter.post("/nexhealth", ah(async (req, res) => {
  const raw = ((req as any).rawBody as Buffer | undefined) ?? Buffer.from(JSON.stringify(req.body ?? {}), "utf8");
  const sig = String(
    req.headers["x-nexhealth-signature"] ?? req.headers["nex-signature"] ?? req.headers["x-signature"] ?? "",
  ) || undefined;
  if (!verifyNexhealthSignature(raw, sig)) {
    return res.status(401).json({ error: "Invalid NexHealth signature" });
  }

  // Acknowledge fast (200) so NexHealth never pauses the endpoint; dedupe + process asynchronously
  const body = (req.body && typeof req.body === "object" ? req.body : JSON.parse(raw.toString("utf8") || "{}")) as any;
  const eventName = String(body?.event ?? body?.event_name ?? body?.type ?? "unknown");
  const apptData = body?.data?.appointment ?? body?.data?.appt ?? body?.data ?? {};
  const externalId = apptData?.id ? String(apptData.id) : "";
  const subdomain = body?.subdomain ? String(body.subdomain) : null;
  const eventKey = computeNexhealthEventKey(raw, body);

  const inserted = await db
    .insert(schema.pmsWebhookEvents)
    .values({
      provider: "NEXHEALTH",
      eventKey,
      eventName,
      subdomain,
      externalId: externalId || null,
      payloadJson: body,
      status: "PENDING",
    })
    .onConflictDoNothing()
    .returning({ id: schema.pmsWebhookEvents.id });

  res.status(200).json({ received: true, duplicate: inserted.length === 0 });

  if (inserted.length > 0 && process.env.PMS_SYNC_INLINE !== "false") {
    const id = inserted[0].id;
    setImmediate(() => {
      void processNexhealthWebhookEvent(id).catch((e) => console.error("[nexhealth webhook]", (e as Error).message));
    });
  }
}));
