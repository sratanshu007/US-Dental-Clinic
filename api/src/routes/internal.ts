// Endpoints used only by the voice agent (authenticated with X-Internal-Key).
// Every tool call is tied to a call record, and the AI can only touch appointments that
// belong to the patient on that call (matched by phone number) — never anyone else's.
import { Router } from "express";
import { config as appConfig } from "../config";
import { and, asc, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { z } from "zod";
import { db, schema } from "../db";
import type { Clinic, Patient } from "../db/schema";
import { audit } from "../lib/audit";
import { decrypt, encrypt } from "../lib/crypto";
import { dobHash, MAX_VERIFY_ATTEMPTS, normalizeDob, sameName } from "../lib/identity";
import { ah, badRequest, HttpError, notFound } from "../lib/http";
import { normalizeUsPhone } from "../lib/phone";
import { speakable } from "../lib/time";
import { requireInternalKey } from "../middleware/auth";
import { addTask, createLead, logActivity, openLeadForPhone, setStage, STAGE_LABEL, type Stage } from "../services/crm";
import { notifyClinic } from "../services/notify";
import { billingAllowsService, features } from "../services/plans";
import {
  bookAppointment, findNextSlots, getAvailability, getClinic, setAppointmentStatus, upsertPatient,
} from "../services/scheduling";
import { bookSlot, getAvailableSlots } from "../services/slots";

export const internalRouter = Router();
internalRouter.use(requireInternalKey);

const AGENT = "voice-agent";

async function upcomingFor(clinicId: string, patientId: string, tz: string) {
  const rows = await db.query.appointments.findMany({
    where: and(
      eq(schema.appointments.clinicId, clinicId),
      eq(schema.appointments.patientId, patientId),
      inArray(schema.appointments.status, ["BOOKED", "CONFIRMED", "NEEDS_RESCHEDULE"]),
    ),
    with: { service: true, provider: true },
    orderBy: asc(schema.appointments.startAt),
    limit: 8,
  });
  const now = new Date();
  return rows
    .filter((a) => a.status === "NEEDS_RESCHEDULE" || a.startAt >= now)
    .slice(0, 5)
    .map((a) => ({
      appointmentId: a.id,
      when: speakable(a.startAt, tz),
      startAt: a.startAt.toISOString(),
      status: a.status,
      service: a.service?.name ?? null,
      provider: a.provider?.name ?? null,
      patientName: a.patientName ?? null,
    }));
}

function inferLeadMetadata(interest?: string | null): { value: number; tags: string[] } {
  const low = (interest ?? "").toLowerCase();
  if (!low) return { value: 0, tags: [] };
  if (/invisalign|aligner|orthodont|braces/.test(low)) return { value: 4800, tags: ["Invisalign"] };
  if (/implant/.test(low)) return { value: 3800, tags: ["Implants"] };
  if (/crown|root canal|bridge|veneer/.test(low)) return { value: 1200, tags: ["Restorative"] };
  if (/whiten/.test(low)) return { value: 299, tags: ["Whitening"] };
  if (/emergen|pain|swelling|broken|chip|toothache|bleed/.test(low)) return { value: 180, tags: ["Emergency"] };
  if (/insurance|ppo|cigna|delta|aetna|metlife|bluecross|medicaid/.test(low)) return { value: 250, tags: ["Insurance"] };
  if (/clean|exam|checkup|check-up|new patient|\$99/.test(low)) return { value: 99, tags: ["New patient"] };
  return { value: 250, tags: [] };
}

async function callerMemoryContext(
  clinic: Clinic,
  phone: string | null,
  patient: Patient | null,
  opts: { includePhi: boolean; excludeCallId?: string },
) {
  if (!phone && !patient) return null;
  const recentCalls = patient
    ? await db.query.calls.findMany({
        where: and(
          eq(schema.calls.clinicId, clinic.id),
          eq(schema.calls.patientId, patient.id),
          opts.excludeCallId ? ne(schema.calls.id, opts.excludeCallId) : undefined,
        ),
        orderBy: desc(schema.calls.startedAt),
        limit: 3,
      })
    : [];

  const openLead = phone ? await openLeadForPhone(clinic.id, phone) : null;
  const leadActivities = openLead
    ? await db.query.crmActivities.findMany({
        where: and(
          eq(schema.crmActivities.leadId, openLead.id),
          opts.includePhi ? undefined : inArray(schema.crmActivities.type, ["CALL", "NOTE"]),
        ),
        orderBy: desc(schema.crmActivities.createdAt),
        limit: 3,
      })
    : [];

  const [upcomingRows, reschedRows] = patient
    ? await Promise.all([
        db.query.appointments.findMany({
          where: and(
            eq(schema.appointments.clinicId, clinic.id),
            eq(schema.appointments.patientId, patient.id),
            gte(schema.appointments.startAt, new Date()),
            inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
          ),
          columns: { id: true },
          limit: 3,
        }),
        db.query.appointments.findMany({
          where: and(
            eq(schema.appointments.clinicId, clinic.id),
            eq(schema.appointments.patientId, patient.id),
            eq(schema.appointments.status, "NEEDS_RESCHEDULE"),
          ),
          with: { service: true },
          limit: 3,
        }),
      ])
    : [[], []];

  const openInquiry = openLead
    ? {
        stage: openLead.status,
        stageLabel: STAGE_LABEL[openLead.status as Stage] ?? openLead.status,
        interest: openLead.interest ?? null,
        tags: openLead.tags ?? [],
        recentNotes: leadActivities
          .map((a) => decrypt(a.textEnc))
          .filter((t): t is string => !!t && t.trim().length > 0),
      }
    : null;

  const decryptedNotes = patient ? decrypt(patient.notesEnc) : null;
  const decryptedInsurance = patient ? decrypt(patient.insuranceEnc) : null;

  return {
    priorCallsCount: recentCalls.length,
    lastCallOutcome: recentCalls[0]?.outcome ?? null,
    openInquiry,
    hasUpcomingAppointment: upcomingRows.length > 0,
    hasNeedsReschedule: reschedRows.length > 0,
    // Only share identity/summary/PHI details once verified (or on an outbound call to that known patient)
    ...(opts.includePhi
      ? {
          recentCalls: recentCalls.map((c) => ({
            when: speakable(c.startedAt, clinic.timezone),
            direction: c.direction,
            purpose: c.purpose,
            outcome: c.outcome ?? null,
            summary: decrypt(c.summaryEnc),
          })),
          needsReschedule: reschedRows.map((a) => ({
            appointmentId: a.id,
            when: speakable(a.startAt, clinic.timezone),
            service: a.service?.name ?? null,
          })),
          savedNotes: decryptedNotes,
          insuranceOnFile: decryptedInsurance,
        }
      : {
          hasSavedInsurance: !!decryptedInsurance,
        }),
  };
}

/** Called when a call connects. Returns everything the agent needs to build its prompt. */
internalRouter.post("/calls/start", ah(async (req, res) => {
  const b = z.object({
    direction: z.enum(["INBOUND", "OUTBOUND"]),
    from: z.string(),
    to: z.string(),
    plivoCallUuid: z.string().nullish(),
    taskId: z.string().nullish(),
  }).parse(req.body);

  let clinicId: string;
  let clinic: Clinic | null = null;
  let patient: Patient | null = null;
  let purpose: "RECEPTION" | "NO_SHOW_REBOOK" | "FEEDBACK" = "RECEPTION";
  let appointmentId: string | null = null;
  let missedAppointment: { when: string; service: string | null } | null = null;

  if (b.direction === "INBOUND") {
    const to = normalizeUsPhone(b.to);
    let found = to ? await db.query.clinics.findFirst({ where: eq(schema.clinics.aiPhoneNumber, to) }) : null;
    if (!found && to) {
      // Extra numbers (Pro plan)
      const extra = await db.query.clinicNumbers.findFirst({ where: eq(schema.clinicNumbers.number, to) });
      if (extra) found = await db.query.clinics.findFirst({ where: eq(schema.clinics.id, extra.clinicId) });
    }
    // Fallback: If no clinic matches this specific number, but only one active clinic exists, use it
    if (!found) {
      const activeClinics = await db.query.clinics.findMany({
        where: eq(schema.clinics.active, true),
        limit: 2,
      });
      if (activeClinics.length === 1) {
        found = activeClinics[0];
      }
    }
    if (!found || !found.active || !found.aiEnabled || !billingAllowsService(found)) throw notFound("No active clinic for this number");
    clinic = found;
    clinicId = clinic.id;
    const from = normalizeUsPhone(b.from);
    if (from) {
      patient = (await db.query.patients.findFirst({
        where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, from)),
      })) ?? null;
    }
  } else {
    if (!b.taskId) throw badRequest("taskId required for outbound");
    const task = await db.query.outboundTasks.findFirst({
      where: eq(schema.outboundTasks.id, b.taskId),
      with: { patient: true, appointment: { with: { service: true } } },
    });
    if (!task) throw notFound("Task not found");
    clinicId = task.clinicId;
    patient = task.patient;
    purpose = task.purpose;
    appointmentId = task.appointmentId;
    clinic = await getClinic(clinicId);
    if (task.appointment) missedAppointment = { when: speakable(task.appointment.startAt, clinic.timezone), service: task.appointment.service?.name ?? null };
  }

  const f = features(clinic);

  const callerPhone = b.direction === "INBOUND" ? normalizeUsPhone(b.from) : normalizeUsPhone(b.to);
  const [[call], services, providers] = await Promise.all([
    db.insert(schema.calls).values({
      clinicId, patientId: patient?.id, appointmentId, taskId: b.taskId ?? null, plivoCallUuid: b.plivoCallUuid ?? null,
      direction: b.direction, purpose, fromNumber: b.from, toNumber: b.to,
    }).returning(),
    db.query.services.findMany({
      where: and(eq(schema.services.clinicId, clinicId), eq(schema.services.active, true)),
    }),
    db.query.providers.findMany({
      where: and(eq(schema.providers.clinicId, clinicId), eq(schema.providers.active, true)),
    }),
  ]);
  const memory = await callerMemoryContext(clinic, callerPhone, patient, {
    includePhi: b.direction === "OUTBOUND",
    excludeCallId: call.id,
  });
  const now = DateTime.now().setZone(clinic.timezone);

  await audit(null, { action: "CALL_STARTED", entity: "call", entityId: call.id, clinicId, meta: { direction: b.direction, purpose } }, AGENT);

  res.json({
    callId: call.id,
    purpose,
    clinic: {
      name: clinic.name, timezone: clinic.timezone, address: clinic.address, website: clinic.website,
      businessHours: clinic.businessHours, greeting: clinic.aiGreeting, extraInstructions: clinic.aiExtraInstructions,
      transferNumber: clinic.transferNumber, smsEnabled: clinic.smsEnabled,
      // Phone line rules the agent must follow (AI + transcription disclosure, automated-call consent)
      collectInsurance: true,
      nowLocal: now.toFormat("cccc, LLLL d, yyyy h:mm a"), todayISO: now.toISODate(),
    },
    services: services.map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin, description: s.description })),
    providers: providers.map((p) => ({ id: p.id, name: p.name, title: p.title })),
    // Inbound: caller ID can be spoofed, so the agent only learns whether the number is known.
    // Details come from find_my_appointments after the caller gives their first name.
    // Outbound: we dialed a number on file; the agent confirms it is talking to this person first.
    patient: patient
      ? b.direction === "INBOUND"
        ? { known: true, isNew: patient.isNew, smsConsent: patient.smsConsent, hasDob: !!patient.dobHash }
        : { known: true, isNew: patient.isNew, smsConsent: patient.smsConsent, firstName: patient.firstName, hasDob: !!patient.dobHash }
      : null,
    missedAppointment,
    memory,
    features: f,
  });
}));

/** The phone number whose appointments this call may manage. */
async function callContext(callId: string) {
  const call = await db.query.calls.findFirst({ where: eq(schema.calls.id, callId) });
  if (!call) throw notFound("Call not found");
  const clinic = await getClinic(call.clinicId);
  const phone =
    call.direction === "INBOUND" ? normalizeUsPhone(call.fromNumber) : normalizeUsPhone(call.toNumber);
  return { call, clinic, phone };
}

async function setOutcome(callId: string, outcome: string, appointmentId?: string) {
  await db.update(schema.calls).set({ outcome, ...(appointmentId ? { appointmentId } : {}) }).where(eq(schema.calls.id, callId));
}

async function ownedAppointment(
  call: { verifiedPatientId: string | null }, clinicId: string, phone: string | null, appointmentId: string,
) {
  if (!phone) throw new HttpError(403, "Caller ID unavailable — cannot change appointments");
  if (!call.verifiedPatientId) throw new HttpError(403, "Verify the caller with verify_caller first");
  const a = await db.query.appointments.findFirst({
    where: and(eq(schema.appointments.id, appointmentId), eq(schema.appointments.clinicId, clinicId)),
    with: { patient: true },
  });
  if (!a || a.patient.phone !== phone || a.patientId !== call.verifiedPatientId) {
    throw new HttpError(403, "That appointment is not on file for this caller");
  }
  return a;
}

/** Single entry point for all AI tool calls. */
internalRouter.post("/tools/:name", ah(async (req, res) => {
  const { callId, args } = z.object({ callId: z.string(), args: z.record(z.string(), z.any()).default({}) }).parse(req.body);
  const { call, clinic, phone } = await callContext(callId);
  const tz = clinic.timezone;
  const name = req.params.name;
  const log = (action: string, entityId?: string) =>
    audit(null, { action: `AI_${action}`, entity: "call", entityId: entityId ?? call.id, clinicId: clinic.id }, AGENT);

  switch (name) {
    case "get_available_slots": {
      const a = z.object({
        date: z.string().optional(),
        partOfDay: z.enum(["morning", "afternoon", "evening", "any"]).optional(),
      }).parse(args);
      const cleanDate = a.date && /^\d{4}-\d{2}-\d{2}/.test(a.date.trim()) ? a.date.trim().slice(0, 10) : undefined;
      return res.json(await getAvailableSlots(clinic.id, { date: cleanDate, partOfDay: a.partOfDay }));
    }

    case "book_slot": {
      const a = z.object({
        slot_id: z.string().min(1),
        patient_name: z.string().min(1).max(120),
        phone: z.string().optional(),
        reason: z.string().max(200).optional(),
        smsConsent: z.boolean().optional(),
        callConsent: z.boolean().optional(),
        dateOfBirth: z.string().max(40).optional(),
        insurance: z.string().max(200).optional(),
      }).parse(args);
      const cleanName = a.patient_name.trim();
      if (!cleanName || cleanName.length < 2 || /^(patient|caller|unknown|guest|user|me|myself|n\/a|na|none|somebody)$/i.test(cleanName)) {
        return res.json({ ok: false, error: "Ask the caller for the patient's real full name for this appointment first." });
      }
      const bookPhone = normalizeUsPhone(a.phone) ?? phone;
      if (a.dateOfBirth && !normalizeDob(a.dateOfBirth)) {
        return res.json({ ok: false, error: "That date of birth didn't sound right. Ask again for month, day and year." });
      }
      if (!bookPhone) {
        return res.json({ ok: false, error: "Need a phone number for the appointment. Ask the caller for their 10 digit number." });
      }
      const nameParts = cleanName.split(/\s+/);
      const firstName = nameParts[0] || "Patient";
      const lastName = nameParts.slice(1).join(" ") || undefined;
      const isNoShowRebook = call.purpose === "NO_SHOW_REBOOK" && !!call.appointmentId;
      const [onFile, missedAppt] = await Promise.all([
        db.query.patients.findFirst({
          where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, bookPhone)),
        }),
        isNoShowRebook && call.appointmentId
          ? db.query.appointments.findFirst({
              where: and(eq(schema.appointments.id, call.appointmentId), eq(schema.appointments.clinicId, clinic.id)),
            })
          : Promise.resolve(null),
      ]);
      const mayEdit = !onFile || call.verifiedPatientId === onFile.id || (call.direction === "OUTBOUND" && call.patientId === onFile.id);
      const booked = await bookSlot({
        clinicId: clinic.id,
        clinic,
        slotId: a.slot_id,
        patientPhone: bookPhone,
        patientName: cleanName,
        firstName: !onFile || !onFile.firstName ? firstName : undefined,
        lastName: !onFile || !onFile.lastName ? lastName : undefined,
        serviceId: missedAppt?.serviceId ?? undefined,
        providerId: missedAppt?.providerId ?? undefined,
        reason: a.reason ?? missedAppt?.reason ?? undefined,
        smsConsent: mayEdit || !onFile ? (a.smsConsent ?? true) : (onFile?.smsConsent || a.smsConsent === true),
        callConsent: a.callConsent === true && mayEdit ? true : undefined,
        dateOfBirth: a.dateOfBirth,
        insurance: mayEdit ? a.insurance : undefined,
        rescheduledFromId: missedAppt?.id,
        keepRescheduledStatus: !!missedAppt,
        source: call.direction === "INBOUND" ? "AI_CALL" : "AI_OUTBOUND",
      });
      if (!booked.ok) {
        return res.json({
          ok: false,
          error: booked.error,
          message: booked.message,
          alternatives: booked.alternatives,
        });
      }
      const { appointment: appt, when, slot: bookedSlotView } = booked;
      const outcomeValue = isNoShowRebook ? "REBOOKED" : "BOOKED";
      const [, openLead, patientRow] = await Promise.all([
        db.update(schema.calls).set({ patientId: appt.patientId, outcome: outcomeValue, appointmentId: appt.id }).where(eq(schema.calls.id, call.id)),
        openLeadForPhone(clinic.id, bookPhone),
        onFile ? Promise.resolve(onFile) : db.query.patients.findFirst({ where: eq(schema.patients.id, appt.patientId) }),
        log(outcomeValue, appt.id),
      ]);
      if (call.taskId) {
        await db.update(schema.outboundTasks).set({ status: "DONE" }).where(eq(schema.outboundTasks.id, call.taskId));
      }
      if (openLead) {
        await Promise.all([
          ["NEW", "CONTACTED"].includes(openLead.status) ? setStage(openLead, "APPT", "AI receptionist") : Promise.resolve(),
          logActivity(openLead, "APPT", `${isNoShowRebook ? "AI rebooked no-show appointment" : "AI booked an appointment"} for ${when}.`, "AI receptionist"),
        ]);
      } else if (patientRow?.isNew) {
        const meta = inferLeadMetadata(a.reason);
        await createLead({
          clinicId: clinic.id, clinic, phone: bookPhone, patientId: patientRow.id, name: cleanName,
          interest: a.reason ?? "New patient visit", source: call.direction === "INBOUND" ? "AI call" : "AI outbound", stage: "APPT",
          value: meta.value || 99, tags: meta.tags.length ? [...new Set(["New patient", ...meta.tags])] : ["New patient"],
          actor: "AI receptionist", activity: { type: "APPT", text: `AI booked an appointment for ${when}.` },
        });
      }
      return res.json({
        ok: true,
        appointmentId: appt.id,
        slot_id: bookedSlotView.slot_id,
        date: bookedSlotView.date,
        time: bookedSlotView.time,
        when,
        rebooked: isNoShowRebook,
        smsSent: !appConfig.dryRun && clinic.smsEnabled,
      });
    }

    case "check_availability": {
      const a = z.object({
        date: z.string().optional(),
        partOfDay: z.enum(["morning", "afternoon", "evening", "any"]).optional(),
        serviceId: z.string().optional(),
        providerId: z.string().optional(),
      }).parse(args);
      const dateStr = a.date && /^\d{4}-\d{2}-\d{2}/.test(a.date) ? a.date.slice(0, 10) : undefined;
      const validService = a.serviceId
        ? await db.query.services.findFirst({ where: and(eq(schema.services.id, a.serviceId), eq(schema.services.clinicId, clinic.id), eq(schema.services.active, true)) })
        : null;
      const validProvider = a.providerId
        ? await db.query.providers.findFirst({ where: and(eq(schema.providers.id, a.providerId), eq(schema.providers.clinicId, clinic.id), eq(schema.providers.active, true)) })
        : null;
      const serviceId = validService?.id;
      const providerId = validProvider?.id;
      let slots = dateStr
        ? await getAvailability({ clinicId: clinic.id, date: dateStr, serviceId, providerId })
        : await findNextSlots({ clinicId: clinic.id, serviceId, providerId, partOfDay: a.partOfDay, limit: 4 });
      if (dateStr && a.partOfDay && a.partOfDay !== "any") {
        slots = slots.filter((s) => {
          const h = DateTime.fromISO(s.startAt).setZone(tz).hour;
          return a.partOfDay === "morning" ? h < 12 : a.partOfDay === "afternoon" ? h >= 12 && h < 17 : h >= 17;
        });
      }
      // Offer a short list — easier to say on the phone
      const pick = slots.length > 6 ? slots.filter((_, i) => i % Math.ceil(slots.length / 6) === 0).slice(0, 6) : slots;
      return res.json({ slots: pick.map((s) => ({ startAt: s.startAt, when: s.label, provider: s.providerName })), message: pick.length ? undefined : "No openings for that request." });
    }

    case "book_appointment": {
      const a = z.object({
        startAt: z.string(),
        firstName: z.string().min(1),
        lastName: z.string().optional(),
        serviceId: z.string().optional(),
        providerId: z.string().optional(),
        reason: z.string().max(200).optional(),
        smsConsent: z.boolean().optional(),
        callConsent: z.boolean().optional(),
        dateOfBirth: z.string().max(40).optional(),
        insurance: z.string().max(200).optional(),
        callbackPhone: z.string().optional(),
      }).parse(args);
      const bookPhone = phone ?? normalizeUsPhone(a.callbackPhone);
      if (a.dateOfBirth && !normalizeDob(a.dateOfBirth)) {
        return res.json({ ok: false, error: "That date of birth didn't sound right. Ask again for month, day and year." });
      }
      if (!bookPhone) return res.json({ ok: false, error: "Need a phone number for the appointment. Ask the caller for their 10 digit number." });
      const [validService, validProvider, onFile] = await Promise.all([
        a.serviceId
          ? db.query.services.findFirst({ where: and(eq(schema.services.id, a.serviceId), eq(schema.services.clinicId, clinic.id), eq(schema.services.active, true)) })
          : Promise.resolve(null),
        a.providerId
          ? db.query.providers.findFirst({ where: and(eq(schema.providers.id, a.providerId), eq(schema.providers.clinicId, clinic.id), eq(schema.providers.active, true)) })
          : Promise.resolve(null),
        db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, bookPhone)) }),
      ]);
      // An unverified caller may book, but may not rename an existing patient record on this number.
      const mayEdit = !onFile || call.verifiedPatientId === onFile.id;
      try {
        const appt = await bookAppointment({
          clinicId: clinic.id,
          clinic,
          durationMin: validService?.durationMin ?? clinic.slotMinutes,
          patientPhone: bookPhone,
          firstName: mayEdit || !onFile?.firstName ? a.firstName : undefined,
          lastName: mayEdit || !onFile?.lastName ? a.lastName : undefined,
          startAt: a.startAt, serviceId: validService?.id, providerId: validProvider?.id, reason: a.reason,
          smsConsent: mayEdit || !onFile ? (a.smsConsent ?? true) : (onFile?.smsConsent || a.smsConsent === true),
          // Only when the caller said yes to calls about their visit, including automated calls (TCPA)
          callConsent: a.callConsent === true && mayEdit ? true : undefined,
          dateOfBirth: a.dateOfBirth,
          insurance: mayEdit ? a.insurance : undefined,
          source: call.direction === "INBOUND" ? "AI_CALL" : "AI_OUTBOUND",
        });
        const when = speakable(appt.startAt, tz);
        const [, openLead, patientRow] = await Promise.all([
          db.update(schema.calls).set({ patientId: appt.patientId, outcome: "BOOKED", appointmentId: appt.id }).where(eq(schema.calls.id, call.id)),
          openLeadForPhone(clinic.id, bookPhone),
          onFile ? Promise.resolve(onFile) : db.query.patients.findFirst({ where: eq(schema.patients.id, appt.patientId) }),
          log("BOOKED", appt.id),
        ]);
        if (openLead) {
          await Promise.all([
            ["NEW", "CONTACTED"].includes(openLead.status) ? setStage(openLead, "APPT", "AI receptionist") : Promise.resolve(),
            logActivity(openLead, "APPT", `AI booked an appointment for ${when}.`, "AI receptionist"),
          ]);
        } else if (patientRow?.isNew) {
          await createLead({
            clinicId: clinic.id, clinic, phone: bookPhone, patientId: patientRow.id, name: [a.firstName, a.lastName].filter(Boolean).join(" "),
            interest: a.reason ?? "New patient visit", source: call.direction === "INBOUND" ? "AI call" : "AI outbound", stage: "APPT",
            tags: ["New patient"], actor: "AI receptionist", activity: { type: "APPT", text: `AI booked an appointment for ${when}.` },
          });
        }
        return res.json({
          ok: true,
          appointmentId: appt.id,
          when,
          smsSent: !appConfig.dryRun && clinic.smsEnabled,
        });
      } catch (e) {
        if (e instanceof HttpError && e.status === 409) return res.json({ ok: false, error: "That time was just taken. Check availability again and offer other times." });
        throw e;
      }
    }

    case "verify_caller": {
      // Caller ID can be spoofed: before reading out or changing an existing appointment, the caller must
      // give the first name AND date of birth on file (or last name, for patients with no DOB on file yet).
      const a = z.object({
        firstName: z.string().min(1).max(60),
        lastName: z.string().max(60).optional(),
        dateOfBirth: z.string().max(40).optional(),
      }).parse(args);
      if (!phone) return res.json({ verified: false, message: "Caller ID unavailable. Offer to have the front desk call back." });
      if (call.verifiedPatientId) return res.json({ verified: true });
      if (call.verifyAttempts >= MAX_VERIFY_ATTEMPTS) {
        return res.json({ verified: false, locked: true, message: "Too many attempts. Do not share any details. Offer a callback from the front desk with save_inquiry." });
      }
      const p = await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, phone)) });
      const [{ verifyAttempts }] = await db.update(schema.calls)
        .set({ verifyAttempts: sql`${schema.calls.verifyAttempts} + 1` })
        .where(eq(schema.calls.id, call.id)).returning({ verifyAttempts: schema.calls.verifyAttempts });
      const left = MAX_VERIFY_ATTEMPTS - verifyAttempts;
      const fail = async (needs?: string) => {
        await log("IDENTITY_MISMATCH");
        if (left <= 0) {
          await notifyClinic(clinic.id, "SECURITY", "Caller failed identity check", "A caller could not verify their identity 3 times. Review the call in the dashboard.", `/calls/${call.id}`);
          return res.json({ verified: false, locked: true, message: "Could not verify. Do not share any details. Offer a callback from the front desk." });
        }
        return res.json({ verified: false, attemptsLeft: left, message: needs ?? "Details don't match our records. Do not share any appointment details. You may ask them to repeat once." });
      };
      if (!p || !sameName(p.firstName, a.firstName)) return fail();
      if (p.dobHash) {
        const dob = normalizeDob(a.dateOfBirth);
        if (!dob) { // Not counted as a miss: they just haven't said it yet
          await db.update(schema.calls).set({ verifyAttempts: sql`${schema.calls.verifyAttempts} - 1` }).where(eq(schema.calls.id, call.id));
          return res.json({ verified: false, needs: "dateOfBirth", message: "Ask for their date of birth (month, day and year), then call verify_caller again." });
        }
        if (dobHash(dob) !== p.dobHash) return fail();
      } else {
        if (!p.lastName) {
          // Only a first name on file: weakest case. Allow, but staff can add a DOB in the dashboard.
        } else if (!a.lastName) {
          await db.update(schema.calls).set({ verifyAttempts: sql`${schema.calls.verifyAttempts} - 1` }).where(eq(schema.calls.id, call.id));
          return res.json({ verified: false, needs: "lastName", message: "Ask for their last name, then call verify_caller again." });
        } else if (!sameName(p.lastName, a.lastName)) return fail();
      }
      await db.update(schema.calls).set({ verifiedPatientId: p.id, verifiedAt: new Date(), patientId: p.id }).where(eq(schema.calls.id, call.id));
      await log("IDENTITY_VERIFIED");
      const verifiedMemory = await callerMemoryContext(clinic, phone, p, { includePhi: true, excludeCallId: call.id });
      // Ask for a DOB next time if we don't have one yet
      return res.json({ verified: true, askDobForRecords: !p.dobHash, memory: verifiedMemory });
    }

    case "find_my_appointments": {
      if (!phone) return res.json({ appointments: [], message: "Caller ID unavailable. Offer to have the front desk call back." });
      if (!call.verifiedPatientId) return res.json({ appointments: [], message: "Verify the caller first with verify_caller. Do not share any details yet." });
      return res.json({ appointments: await upcomingFor(clinic.id, call.verifiedPatientId, tz) });
    }

    case "save_date_of_birth": {
      // After a weak (name-only) verification, store a DOB so future calls use the stronger check.
      const a = z.object({ dateOfBirth: z.string().max(40) }).parse(args);
      if (!call.verifiedPatientId) return res.json({ ok: false, error: "Caller not verified." });
      const dob = normalizeDob(a.dateOfBirth);
      if (!dob) return res.json({ ok: false, error: "Ask again for month, day and year." });
      const p = await db.query.patients.findFirst({ where: eq(schema.patients.id, call.verifiedPatientId) });
      if (p && !p.dobHash) await db.update(schema.patients).set({ dobHash: dobHash(dob), dobEnc: encrypt(dob) }).where(eq(schema.patients.id, p.id));
      return res.json({ ok: true });
    }

    case "opt_out_calls": {
      // "Stop calling me" / "take me off your list" — honored immediately for automated calls (TCPA).
      const target = call.patientId ?? (phone
        ? (await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, phone)) }))?.id
        : undefined);
      if (target) {
        await db.update(schema.patients).set({ callOptOut: true, callConsent: false }).where(eq(schema.patients.id, target));
        await db.update(schema.outboundTasks).set({ status: "CANCELLED", lastError: "patient opted out of calls" })
          .where(and(eq(schema.outboundTasks.patientId, target), eq(schema.outboundTasks.status, "PENDING"), eq(schema.outboundTasks.channel, "CALL")));
      }
      await log("CALL_OPT_OUT");
      return res.json({ ok: true });
    }

    case "reschedule_appointment": {
      const a = z.object({
        appointmentId: z.string(),
        slot_id: z.string().optional(),
        newStartAt: z.string().optional(),
      }).parse(args);
      if (!a.slot_id && !a.newStartAt) {
        return res.json({ ok: false, error: "Pick a slot from get_available_slots first." });
      }
      const old = await ownedAppointment(call, clinic.id, phone, a.appointmentId);
      if (a.slot_id) {
        const booked = await bookSlot({
          clinicId: clinic.id,
          clinic,
          slotId: a.slot_id,
          patientPhone: old.patient.phone,
          patientName: old.patientName ?? undefined,
          serviceId: old.serviceId,
          providerId: old.providerId,
          reason: old.reason ?? undefined,
          rescheduledFromId: old.id,
          source: call.direction === "INBOUND" ? "AI_CALL" : "AI_OUTBOUND",
        });
        if (!booked.ok) {
          return res.json({ ok: false, error: booked.error, message: booked.message, alternatives: booked.alternatives });
        }
        await setOutcome(call.id, "RESCHEDULED", booked.appointment.id);
        await log("RESCHEDULED", booked.appointment.id);
        return res.json({ ok: true, appointmentId: booked.appointment.id, slot_id: booked.slot.slot_id, when: booked.when });
      }
      try {
        const appt = await bookAppointment({
          clinicId: clinic.id, patientPhone: old.patient.phone, startAt: a.newStartAt!, serviceId: old.serviceId,
          providerId: old.providerId, reason: old.reason ?? undefined, rescheduledFromId: old.id,
          source: call.direction === "INBOUND" ? "AI_CALL" : "AI_OUTBOUND",
        });
        await setOutcome(call.id, "RESCHEDULED", appt.id);
        await log("RESCHEDULED", appt.id);
        return res.json({ ok: true, appointmentId: appt.id, when: speakable(appt.startAt, tz) });
      } catch (e) {
        if (e instanceof HttpError && e.status === 409) return res.json({ ok: false, error: "That time was just taken. Offer other times." });
        throw e;
      }
    }

    case "cancel_appointment": {
      const a = z.object({ appointmentId: z.string() }).parse(args);
      await ownedAppointment(call, clinic.id, phone, a.appointmentId);
      await setAppointmentStatus(clinic.id, a.appointmentId, "CANCELLED");
      await setOutcome(call.id, "CANCELLED", a.appointmentId);
      await notifyClinic(clinic.id, "CANCELLED", "Appointment cancelled", "A patient cancelled by phone. Open the app for details.", `/appointments/${a.appointmentId}`);
      await log("CANCELLED", a.appointmentId);
      return res.json({ ok: true });
    }

    case "confirm_appointment": {
      const a = z.object({ appointmentId: z.string() }).parse(args);
      await ownedAppointment(call, clinic.id, phone, a.appointmentId);
      await setAppointmentStatus(clinic.id, a.appointmentId, "CONFIRMED");
      await log("CONFIRMED", a.appointmentId);
      return res.json({ ok: true });
    }

    case "save_inquiry": {
      const a = z.object({ name: z.string().optional(), interest: z.string().min(2).max(300), callbackPhone: z.string().optional() }).parse(args);
      const leadPhone = normalizeUsPhone(a.callbackPhone) ?? phone;
      if (!leadPhone) return res.json({ ok: false, error: "Ask for a callback number first." });
      const existingPatient = await db.query.patients.findFirst({
        where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, leadPhone)),
      });
      const cleanName = a.name?.trim();
      const firstPart = cleanName ? cleanName.split(/\s+/)[0] : undefined;
      const lastPart = cleanName ? cleanName.split(/\s+/).slice(1).join(" ") || undefined : undefined;
      const maySetName = !existingPatient || !existingPatient.firstName || call.verifiedPatientId === existingPatient.id;
      const patient = await upsertPatient(
        clinic.id,
        leadPhone,
        maySetName ? { firstName: firstPart, lastName: lastPart } : {},
      );
      const meta = inferLeadMetadata(a.interest);
      const existing = await openLeadForPhone(clinic.id, leadPhone);
      let leadId: string;
      if (existing) {
        const mergedTags = [...new Set([...(existing.tags ?? []), ...meta.tags])];
        await db
          .update(schema.leads)
          .set({
            ...(!existing.name && cleanName ? { name: cleanName } : {}),
            ...(existing.value === 0 && meta.value > 0 ? { value: meta.value } : {}),
            ...(mergedTags.length > (existing.tags?.length ?? 0) ? { tags: mergedTags } : {}),
            ...(!existing.patientId ? { patientId: patient.id } : {}),
          })
          .where(eq(schema.leads.id, existing.id));
        await logActivity(existing, "CALL", `AI call: ${a.interest}`, "AI receptionist");
        await addTask(existing, { title: `Call back: ${a.interest}`.slice(0, 120), dueInMinutes: 60 });
        leadId = existing.id;
      } else {
        const lead = await createLead({
          clinicId: clinic.id, patientId: patient.id, name: cleanName, phone: leadPhone, interest: a.interest,
          value: meta.value, tags: meta.tags,
          source: call.direction === "INBOUND" ? "AI call" : "AI outbound", actor: "AI receptionist",
          activity: { type: "CALL", text: `AI call: ${a.interest}` },
          task: { title: `Call back: ${a.interest}`.slice(0, 120), dueInMinutes: 60 },
        });
        leadId = lead.id;
      }
      await db.update(schema.calls).set({
        patientId: call.patientId ?? patient.id,
        ...(call.outcome ? {} : { outcome: "LEAD" }),
      }).where(eq(schema.calls.id, call.id));
      await notifyClinic(clinic.id, "NEW_LEAD", "New inquiry captured", "The AI receptionist captured a new inquiry. Open the CRM to follow up.", `/crm`);
      await log("LEAD", leadId);
      return res.json({ ok: true, leadId });
    }

    case "save_patient_note": {
      const a = z.object({
        note: z.string().max(500).optional(),
        insurance: z.string().max(200).optional(),
        preferredTime: z.string().max(120).optional(),
      }).parse(args);
      const parts = [a.note?.trim(), a.preferredTime?.trim() ? `Preferred time: ${a.preferredTime.trim()}` : undefined]
        .filter((v): v is string => !!v);
      const noteText = parts.join(" · ");
      const ins = a.insurance?.trim();
      if (!noteText && !ins) return res.json({ ok: false, error: "Provide note, preferredTime, or insurance to save." });

      const targetPatient = call.verifiedPatientId || call.patientId
        ? await db.query.patients.findFirst({ where: eq(schema.patients.id, call.verifiedPatientId ?? call.patientId!) })
        : phone
          ? await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, phone)) })
          : null;

      const mayEditPatient = !!targetPatient && (
        call.verifiedPatientId === targetPatient.id ||
        call.direction === "OUTBOUND" ||
        call.outcome === "BOOKED" ||
        call.outcome === "REBOOKED"
      );

      if (mayEditPatient && targetPatient) {
        const existingNotes = decrypt(targetPatient.notesEnc) ?? "";
        const nextNotes = noteText
          ? existingNotes && !existingNotes.includes(noteText)
            ? `${existingNotes}\n${noteText}`
            : existingNotes || noteText
          : undefined;
        await db.update(schema.patients).set({
          ...(nextNotes !== undefined ? { notesEnc: encrypt(nextNotes) } : {}),
          ...(ins ? { insuranceEnc: encrypt(ins) } : {}),
        }).where(eq(schema.patients.id, targetPatient.id));
      }

      if (phone) {
        const lead = await openLeadForPhone(clinic.id, phone);
        if (lead) {
          const text = [noteText, ins ? `Insurance: ${ins}` : undefined].filter(Boolean).join(" · ");
          if (text) await logActivity(lead, "NOTE", text, "AI receptionist");
        }
      }
      await log("PATIENT_MEMORY_SAVED");
      return res.json({ ok: true });
    }

    case "save_feedback": {
      const a = z.object({ rating: z.number().int().min(1).max(5).optional(), comment: z.string().max(2000).optional() }).parse(args);
      if (!call.patientId) throw badRequest("No patient on this call");
      await db.insert(schema.feedback).values({
        clinicId: clinic.id, patientId: call.patientId, appointmentId: call.appointmentId, rating: a.rating,
        commentEnc: encrypt(a.comment), channel: "CALL",
      });
      await setOutcome(call.id, "FEEDBACK");
      if (a.rating !== undefined && a.rating <= 3) {
        await notifyClinic(clinic.id, "FEEDBACK", "Low feedback score", `A patient rated their visit ${a.rating}/5. Open the app to see the comment.`, `/feedback`);
      }
      await log("FEEDBACK");
      return res.json({ ok: true });
    }

    case "transfer_requested": {
      const a = z.object({ reason: z.string().max(200).optional() }).parse(args);
      await setOutcome(call.id, "TRANSFERRED");
      await notifyClinic(clinic.id, "TRANSFER", "Call transferred to staff", "The AI is transferring a caller to your line now.");
      await log("TRANSFER");
      return res.json({ ok: true, transferNumber: clinic.transferNumber, reason: a.reason });
    }

    default:
      throw notFound(`Unknown tool ${name}`);
  }
}));

/** Call ended: store encrypted transcript + summary. */
internalRouter.post("/calls/:id/end", ah(async (req, res) => {
  const b = z.object({
    transcript: z.string().nullish(),
    summary: z.string().nullish(),
    outcome: z.string().nullish(),
    durationSec: z.number().int().nullish(),
  }).parse(req.body);
  const call = await db.query.calls.findFirst({ where: eq(schema.calls.id, req.params.id) });
  if (!call) throw notFound();
  const finalOutcome = call.outcome ?? b.outcome ?? "INFO";
  await db.update(schema.calls).set({
    endedAt: new Date(),
    durationSec: b.durationSec ?? Math.round((Date.now() - call.startedAt.getTime()) / 1000),
    transcriptEnc: encrypt(b.transcript),
    summaryEnc: encrypt(b.summary),
    outcome: finalOutcome,
  }).where(eq(schema.calls.id, call.id));
  if (call.taskId) {
    await db.update(schema.outboundTasks).set({ status: "DONE" }).where(eq(schema.outboundTasks.id, call.taskId));
  }
  const summaryText = b.summary?.trim();
  if (summaryText && !["LEAD", "BOOKED", "REBOOKED"].includes(finalOutcome)) {
    const callPhone =
      call.direction === "INBOUND" ? normalizeUsPhone(call.fromNumber) : normalizeUsPhone(call.toNumber);
    if (callPhone) {
      const lead = await openLeadForPhone(call.clinicId, callPhone);
      if (lead) {
        await logActivity(lead, "CALL", `AI call (${finalOutcome.toLowerCase()}): ${summaryText}`, "AI receptionist");
      }
    }
  }
  res.json({ ok: true });
}));

/** Outbound call couldn't connect (no answer / busy / failed). */
internalRouter.post("/tasks/:id/result", ah(async (req, res) => {
  const b = z.object({ status: z.enum(["NO_ANSWER", "FAILED", "DONE"]), error: z.string().nullish() }).parse(req.body);
  const task = await db.query.outboundTasks.findFirst({ where: eq(schema.outboundTasks.id, req.params.id) });
  if (!task) throw notFound();
  if (b.status === "DONE") {
    await db.update(schema.outboundTasks).set({ status: "DONE" }).where(eq(schema.outboundTasks.id, task.id));
  } else if (task.attempts >= task.maxAttempts) {
    await db.update(schema.outboundTasks).set({ status: "FAILED", lastError: b.error ?? b.status }).where(eq(schema.outboundTasks.id, task.id));
  } else {
    // Retry next day-ish (dispatcher moves it into calling hours)
    await db.update(schema.outboundTasks).set({
      status: "PENDING", lastError: b.error ?? b.status, nextAttemptAt: new Date(Date.now() + 20 * 3600_000),
    }).where(eq(schema.outboundTasks.id, task.id));
  }
  res.json({ ok: true });
}));
