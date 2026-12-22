// Endpoints used only by the voice agent (authenticated with X-Internal-Key).
// Every tool call is tied to a call record, and the AI can only touch appointments that
// belong to the patient on that call (matched by phone number) — never anyone else's.
import express, { Router } from "express";
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { DateTime } from "luxon";
import { z } from "zod";
import { config } from "../config";
import { db, schema } from "../db";
import type { Patient } from "../db/schema";
import { audit } from "../lib/audit";
import { evaluateBookingRules } from "../lib/bookingGuard";
import { encrypt } from "../lib/crypto";
import { dobHash, hashesEqual, MAX_VERIFY_ATTEMPTS, normalizeDob, phoneHash, sameName, VERIFY_LOCK_MINUTES } from "../lib/identity";
import { alert } from "../lib/alerts";
import { ah, badRequest, HttpError, notFound } from "../lib/http";
import { formatUsPhone, normalizeUsPhone } from "../lib/phone";
import { openWindows, speakable } from "../lib/time";
import { requireInternalKey } from "../middleware/auth";
import { addTask, createLead, logActivity, openLeadForPhone, setStage } from "../services/crm";
import { notifyClinic } from "../services/notify";
import { saveRecording } from "../services/recordings";
import { maybeAskForReview } from "../services/reviews";
import { sendSms } from "../services/sms";
import { retryOrFail, transitionTask } from "../services/tasks";
import { billingAllowsService, features } from "../services/plans";
import {
  bookAppointment, findNextSlots, findPatientForPhone, getAvailability, getClinic, resolveInboundCallerHint, setAppointmentStatus, upsertPatient,
} from "../services/scheduling";
import { getNexAvailableSlots, isLiveNexhealthClinic, NexhealthError, type NexSlot } from "../services/nexhealth";

export const internalRouter = Router();
internalRouter.use(requireInternalKey);

const AGENT = "voice-agent";
const offeredNexSlots = new Map<string, { slot: NexSlot; at: number }>();

function cacheOfferedSlot(callId: string, slot: NexSlot) {
  const key = `${callId}:${Date.parse(slot.startAt)}`;
  offeredNexSlots.set(key, { slot, at: Date.now() });
  if (offeredNexSlots.size > 5000) {
    const cutoff = Date.now() - 3600_000;
    for (const [k, v] of offeredNexSlots) {
      if (v.at < cutoff) offeredNexSlots.delete(k);
    }
  }
}

function takeOfferedSlot(callId: string, startAt: string): NexSlot | undefined {
  const ms = Date.parse(startAt);
  if (Number.isNaN(ms)) return undefined;
  return offeredNexSlots.get(`${callId}:${ms}`)?.slot;
}

async function upcomingFor(clinicId: string, patientId: string, tz: string) {
  const rows = await db.query.appointments.findMany({
    where: and(
      eq(schema.appointments.clinicId, clinicId),
      eq(schema.appointments.patientId, patientId),
      gte(schema.appointments.startAt, new Date()),
      inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
    ),
    with: { service: true, provider: true },
    orderBy: asc(schema.appointments.startAt),
    limit: 5,
  });
  return rows.map((a) => ({
    appointmentId: a.id, when: speakable(a.startAt, tz), startAt: a.startAt.toISOString(), status: a.status,
    service: a.service?.name ?? null, provider: a.provider?.name ?? null,
  }));
}

async function lastVisitFor(clinicId: string, patientId: string, tz: string) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - 30 * 86400_000);
  const a = await db.query.appointments.findFirst({
    where: and(
      eq(schema.appointments.clinicId, clinicId),
      eq(schema.appointments.patientId, patientId),
      lt(schema.appointments.startAt, now),
      gte(schema.appointments.startAt, cutoff),
      inArray(schema.appointments.status, ["SHOWED", "NO_SHOW", "BOOKED", "CONFIRMED"]),
    ),
    with: { service: true, provider: true },
    orderBy: desc(schema.appointments.startAt),
  });
  if (!a) return null;
  return {
    appointmentId: a.id,
    when: speakable(a.startAt, tz),
    status: a.status,
    service: a.service?.name ?? null,
    provider: a.provider?.name ?? null,
    providerId: a.providerId ?? null,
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
  let patient: Patient | null = null;
  let purpose: "RECEPTION" | "NO_SHOW_REBOOK" | "FEEDBACK" | "RECALL" = "RECEPTION";
  let appointmentId: string | null = null;
  let missedAppointment: { when: string; service: string | null } | null = null;

  if (b.direction === "INBOUND") {
    const rawDigits = b.to.replace(/\D/g, "");
    const to = normalizeUsPhone(b.to) ?? (rawDigits.length >= 10 && rawDigits.length <= 15 ? `+${rawDigits}` : null);
    let clinic = to ? await db.query.clinics.findFirst({ where: eq(schema.clinics.aiPhoneNumber, to) }) : null;
    if (!clinic && to) {
      // Extra numbers (Pro plan)
      const extra = await db.query.clinicNumbers.findFirst({ where: eq(schema.clinicNumbers.number, to) });
      if (extra) clinic = await db.query.clinics.findFirst({ where: eq(schema.clinics.id, extra.clinicId) });
    }
    if (!clinic) return res.json({ available: false, reason: "UNKNOWN_NUMBER", fallbackTransfer: null });
    if (!clinic.active) return res.json({ available: false, reason: "INACTIVE", fallbackTransfer: clinic.transferNumber ?? null });
    if (!clinic.aiEnabled) return res.json({ available: false, reason: "AI_DISABLED", fallbackTransfer: clinic.transferNumber ?? null });
    if (!billingAllowsService(clinic)) return res.json({ available: false, reason: "BILLING", fallbackTransfer: clinic.transferNumber ?? null });
    clinicId = clinic.id;
    // P0-3: Inbound caller ID is never proof of identity; do not resolve or leak patient info on /calls/start.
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
    const clinicTz = (await getClinic(clinicId)).timezone;
    if (task.appointment) missedAppointment = { when: speakable(task.appointment.startAt, clinicTz), service: task.appointment.service?.name ?? null };
  }

  const clinic = await getClinic(clinicId);
  const initialPatientId = b.direction === "INBOUND" ? null : (patient?.id ?? null);
  const [call] = await db.insert(schema.calls).values({
    clinicId, patientId: initialPatientId, appointmentId, taskId: b.taskId ?? null, plivoCallUuid: b.plivoCallUuid ?? null,
    direction: b.direction, purpose, fromNumber: b.from, toNumber: b.to,
  }).returning();
  const f = features(clinic);

  const now = DateTime.now().setZone(clinic.timezone);
  const todayISO = now.toISODate()!;
  const tomorrowISO = now.plus({ days: 1 }).toISODate()!;
  const liveNex = isLiveNexhealthClinic(clinic);
  const [services, providers, todaySlots, fallbackSlots, callerHint] = await Promise.all([
    db.query.services.findMany({
      where: and(eq(schema.services.clinicId, clinicId), eq(schema.services.active, true)),
    }),
    db.query.providers.findMany({
      where: and(eq(schema.providers.clinicId, clinicId), eq(schema.providers.active, true)),
    }),
    // Cost control: for live NexHealth clinics, defer GET /available_slots until caller actually expresses booking intent
    liveNex ? Promise.resolve([]) : getAvailability({ clinicId: clinic.id, date: todayISO }).catch(() => []),
    liveNex ? Promise.resolve([]) : findNextSlots({ clinicId: clinic.id, limit: 6 }).catch(() => []),
    b.direction === "INBOUND"
      ? resolveInboundCallerHint(clinic.id, b.from, call.id).catch(() => null)
      : Promise.resolve(null),
  ]);
  const callerHasUpcoming = b.direction === "INBOUND" ? await phoneHasUpcoming(clinic.id, b.from).catch(() => false) : false;
  // Prioritize today's live dashboard/open slots first; only include future days if today has fewer than 6 openings
  const seenStart = new Set(todaySlots.slice(0, 6).map((s) => s.startAt));
  const openSlots = [...todaySlots.slice(0, 6)];
  for (const s of fallbackSlots) {
    if (openSlots.length >= 6) break;
    if (!seenStart.has(s.startAt)) {
      seenStart.add(s.startAt);
      openSlots.push(s);
    }
  }
  const labelSlot = (startAt: string, label: string) => {
    const iso = DateTime.fromISO(startAt).setZone(clinic.timezone).toISODate();
    if (iso === todayISO) return `Today (${label})`;
    if (iso === tomorrowISO) return `Tomorrow (${label})`;
    return label;
  };

  await audit(null, { action: "CALL_STARTED", entity: "call", entityId: call.id, clinicId, meta: { direction: b.direction, purpose } }, AGENT);

  res.json({
    available: true,
    callId: call.id,
    purpose,
    clinic: {
      name: clinic.name, timezone: clinic.timezone, address: clinic.address, website: clinic.website,
      businessHours: clinic.businessHours, greeting: clinic.aiGreeting, extraInstructions: clinic.aiExtraInstructions,
      transferNumber: clinic.transferNumber, smsEnabled: clinic.smsEnabled,
      insuranceAccepted: clinic.insuranceAccepted, clinicRules: clinic.clinicRules, recordCalls: clinic.recordCalls,
      // Spanish needs the Pro plan and the clinic's own switch
      spanish: clinic.spanishEnabled && f.spanish,
      // Phone line rules the agent must follow (AI + transcription disclosure, automated-call consent)
      collectInsurance: true,
      livePms: liveNex,
      nowLocal: now.toFormat("cccc, LLLL d, yyyy h:mm a"), todayISO: now.toISODate(),
    },
    services: services.map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin, description: s.description })),
    providers: providers.map((p) => ({ id: p.id, name: p.name, title: p.title })),
    openSlots: openSlots.map((s) => ({ startAt: s.startAt, when: labelSlot(s.startAt, s.label), provider: s.providerName })),
    // Inbound: caller ID can be spoofed, so patient stays null until verify_caller succeeds;
    // callerHint only shares a first-name greeting hint for repeat callers/inquiries without exposing appointment data.
    // Outbound: we dialed a number on file; the agent confirms it is talking to this person first.
    patient: b.direction === "OUTBOUND" && patient
      ? {
        known: true, isNew: patient.isNew, smsConsent: patient.smsConsent, firstName: patient.firstName, hasDob: !!patient.dobHash,
        monthsSinceVisit: purpose === "RECALL" && patient.lastVisitAt ? Math.max(1, Math.round((Date.now() - patient.lastVisitAt.getTime()) / (30.4 * 86400_000))) : undefined,
      }
      : null,
    callerHint,
    callerHasUpcoming,
    missedAppointment,
    features: f,
  });
}));

async function bookingGuard(clinicId: string, phone: string, patientId: string | null) {
  const now = new Date();
  const people = await db.query.patients.findMany({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)), columns: { id: true } });
  const ids = people.map((p) => p.id);
  if (!ids.length) return { upcomingForPhone: 0, upcomingForPatient: 0 };
  const rows = await db.query.appointments.findMany({
    where: and(eq(schema.appointments.clinicId, clinicId), inArray(schema.appointments.patientId, ids)),
    columns: { patientId: true, startAt: true, status: true },
  });
  const upcoming = rows.filter((r) => r.startAt > now && (r.status === "BOOKED" || r.status === "CONFIRMED"));
  return {
    upcomingForPhone: upcoming.length,
    upcomingForPatient: patientId ? upcoming.filter((r) => r.patientId === patientId).length : 0,
  };
}

/** True when this phone number already has an upcoming visit on file (boolean only, zero PHI leaked). */
async function phoneHasUpcoming(clinicId: string, rawFrom: string) {
  const phone = normalizeUsPhone(rawFrom);
  if (!phone) return false;
  const people = await db.query.patients.findMany({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)), columns: { id: true } });
  if (!people.length) return false;
  const a = await db.query.appointments.findFirst({
    where: and(
      eq(schema.appointments.clinicId, clinicId),
      inArray(schema.appointments.patientId, people.map((p) => p.id)),
      gte(schema.appointments.startAt, new Date()),
      inArray(schema.appointments.status, ["BOOKED", "CONFIRMED"]),
    ),
    columns: { id: true },
  });
  return !!a;
}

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
    case "check_availability": {
      const a = z.object({
        date: z.string().max(60).optional(),
        partOfDay: z.enum(["morning", "afternoon", "evening", "any"]).optional(),
        after: z.string().max(10).optional(),
        before: z.string().max(10).optional(),
        time: z.string().max(10).optional(),
        serviceId: z.string().optional(),
        providerId: z.string().optional(),
      }).parse(args);

      // Resolve relative/human dates ("today", "tomorrow", "12/14/2026", "January 5") into YYYY-MM-DD in clinic tz
      let resolvedDate: string | undefined;
      if (a.date) {
        const raw = a.date.trim()
          .replace(/^(mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?),?\s+/i, "")
          .replace(/\b(\d{1,2})(st|nd|rd|th)\b/gi, "$1")
          .replace(/\s+/g, " ")
          .trim();
        const low = raw.toLowerCase();
        const nowLocal = DateTime.now().setZone(tz);
        if (low === "today") resolvedDate = nowLocal.toISODate()!;
        else if (low === "tomorrow") resolvedDate = nowLocal.plus({ days: 1 }).toISODate()!;
        else if (/^\d{4}-\d{2}-\d{2}/.test(raw)) resolvedDate = raw.slice(0, 10);
        else {
          const fmtsWithYear = ["M/d/yyyy", "MM/dd/yyyy", "M-d-yyyy", "LLLL d, yyyy", "LLLL d yyyy", "LLL d, yyyy", "LLL d yyyy", "d LLLL yyyy", "d LLL yyyy"];
          const fmtsNoYear = ["LLLL d", "LLL d", "d LLLL", "d LLL", "M/d", "M-d"];
          let parsed: DateTime = DateTime.invalid("unparsed");
          for (const f of fmtsWithYear) {
            const d = DateTime.fromFormat(raw, f, { zone: tz, locale: "en-US" });
            if (d.isValid) { parsed = d; break; }
          }
          if (!parsed.isValid) {
            for (const f of fmtsNoYear) {
              let d = DateTime.fromFormat(raw, f, { zone: tz, locale: "en-US" });
              if (d.isValid) {
                d = d.set({ year: nowLocal.year });
                // S-1: if month-day already passed this year, roll to next year
                if (d.startOf("day") < nowLocal.startOf("day")) d = d.plus({ years: 1 });
                parsed = d;
                break;
              }
            }
          }
          if (!parsed.isValid) {
            const iso = DateTime.fromISO(raw, { zone: tz });
            if (iso.isValid) parsed = iso;
          }
          if (!parsed.isValid) {
            return res.json({ slots: [], ok: false, error: "Could not understand that date. Ask for the month and day." });
          }
          if (parsed > nowLocal.plus({ months: 12 })) {
            return res.json({ slots: [], ok: false, error: "That date is more than 12 months out. Ask for a closer date." });
          }
          resolvedDate = parsed.toISODate()!;
        }
      }

      // Resolve serviceId / providerId even if the LLM passed a name instead of an ID
      let resolvedServiceId = a.serviceId;
      if (resolvedServiceId) {
        const svcs = await db.query.services.findMany({ where: and(eq(schema.services.clinicId, clinic.id), eq(schema.services.active, true)) });
        const byId = svcs.find((s) => s.id === resolvedServiceId);
        if (!byId) {
          const byName = svcs.find((s) => s.name.toLowerCase().includes(resolvedServiceId!.toLowerCase()));
          resolvedServiceId = byName?.id;
        }
      }
      let resolvedProviderId = a.providerId;
      if (resolvedProviderId) {
        const provs = await db.query.providers.findMany({ where: and(eq(schema.providers.clinicId, clinic.id), eq(schema.providers.active, true)) });
        const byId = provs.find((p) => p.id === resolvedProviderId);
        if (!byId) {
          const byName = provs.find((p) => p.name.toLowerCase().includes(resolvedProviderId!.toLowerCase()));
          resolvedProviderId = byName?.id;
        }
      }

      let slots: NexSlot[];
      if (isLiveNexhealthClinic(clinic)) {
        try {
          const r = await getNexAvailableSlots(clinic, {
            date: resolvedDate,
            days: 7,
            serviceId: resolvedServiceId,
            providerId: resolvedProviderId,
            callId: call.id,
          });
          if (r.limitReached) {
            return res.json({
              slots: [],
              ok: false,
              limitReached: true,
              error: "We already checked live openings twice on this call. Offer the times already checked, or call save_inquiry for a front-desk callback.",
            });
          }
          slots = r.slots.length ? r.slots : (r.nearbySlots ?? []);
          for (const s of slots) cacheOfferedSlot(call.id, s);
        } catch (e) {
          const msg = e instanceof NexhealthError ? e.message : "Calendar not responding";
          console.error("[nexhealth check_availability]", msg);
          return res.json({
            slots: [],
            ok: false,
            pmsUnavailable: true,
            error: "The live schedule is temporarily unavailable. Say: 'Let me take your details, our team will confirm your time by text,' and call save_inquiry.",
          });
        }
      } else {
        slots = resolvedDate
          ? await getAvailability({ clinicId: clinic.id, date: resolvedDate, serviceId: resolvedServiceId, providerId: resolvedProviderId })
          : await findNextSlots({ clinicId: clinic.id, serviceId: resolvedServiceId, providerId: resolvedProviderId, partOfDay: a.partOfDay, limit: 12 });
      }
      if ((resolvedDate || isLiveNexhealthClinic(clinic)) && a.partOfDay && a.partOfDay !== "any") {
        slots = slots.filter((s) => {
          const h = DateTime.fromISO(s.startAt).setZone(tz).hour;
          return a.partOfDay === "morning" ? h < 12 : a.partOfDay === "afternoon" ? h >= 12 && h < 17 : h >= 17;
        });
      }
      // S-2: filter by after / before / time BEFORE thinning
      const toMin = (hhmm?: string) => {
        if (!hhmm) return null;
        const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
        return m ? Number(m[1]) * 60 + Number(m[2]) : null;
      };
      const afterMin = toMin(a.after);
      const beforeMin = toMin(a.before);
      const targetMin = toMin(a.time);
      if (afterMin !== null || beforeMin !== null) {
        slots = slots.filter((s) => {
          const dt = DateTime.fromISO(s.startAt).setZone(tz);
          const mins = dt.hour * 60 + dt.minute;
          return (afterMin === null || mins >= afterMin) && (beforeMin === null || mins <= beforeMin);
        });
      }
      if (targetMin !== null && slots.length) {
        slots = [...slots].sort((x, y) => {
          const dx = DateTime.fromISO(x.startAt).setZone(tz);
          const dy = DateTime.fromISO(y.startAt).setZone(tz);
          return Math.abs(dx.hour * 60 + dx.minute - targetMin) - Math.abs(dy.hour * 60 + dy.minute - targetMin);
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
        email: z.string().email().optional(),
        serviceId: z.string().optional(),
        providerId: z.string().optional(),
        reason: z.string().max(200).optional(),
        smsConsent: z.boolean().optional(),
        callConsent: z.boolean().optional(),
        dateOfBirth: z.string().max(40).optional(),
        insurance: z.string().max(200).optional(),
        callbackPhone: z.string().optional(),
        additionalVisit: z.boolean().optional(),
      }).parse(args);
      const bookPhone = phone ?? normalizeUsPhone(a.callbackPhone);
      if (a.dateOfBirth && !normalizeDob(a.dateOfBirth)) {
        return res.json({ ok: false, error: "That date of birth didn't sound right. Ask again for month, day and year." });
      }
      if (!bookPhone) return res.json({ ok: false, error: "Need a phone number for the appointment. Ask the caller for their 10 digit number." });
      // Multi-person phone support: match existing patient on this phone without silent fallback
      const targetDobHash = a.dateOfBirth ? dobHash(normalizeDob(a.dateOfBirth)!) : null;
      const lookup = await findPatientForPhone(
        clinic.id,
        bookPhone,
        { firstName: a.firstName, lastName: a.lastName, dobHash: targetDobHash },
      );
      if (lookup.kind === "ambiguous") {
        return res.json({ ok: false, error: "Ask for the last name and date of birth to tell the people on this number apart." });
      }
      const onFile = lookup.kind === "match" ? lookup.patient : null;
      const mayEdit = !onFile || call.verifiedPatientId === onFile.id;
      // Prevent duplicate same-number re-bookings and cap total active visits per phone
      const counts = await bookingGuard(clinic.id, bookPhone, onFile?.id ?? null);
      const guard = evaluateBookingRules({
        upcomingForPatient: counts.upcomingForPatient,
        upcomingForPhone: counts.upcomingForPhone,
        maxUpcomingPerPhone: config.booking.maxUpcomingPerPhone,
        additionalVisit: a.additionalVisit,
      });
      if (!guard.ok) {
        if (guard.reason === "duplicate") {
          return res.json({
            ok: false,
            duplicate: true,
            error: "This person already has an upcoming visit. Don't share any details. Ask: would they like to reschedule that visit (then verify_caller and use reschedule_appointment), or do they need a second, separate visit? Only if they clearly want a second visit, call book_appointment again with additionalVisit true.",
          });
        }
        await setOutcome(call.id, "BOOKING_LIMIT");
        return res.json({
          ok: false,
          limit: true,
          error: "This number already has the most upcoming visits we can book by phone. Offer to reschedule an existing one (verify_caller first), or save_inquiry so the team calls back.",
        });
      }
      try {
        const offered = takeOfferedSlot(call.id, a.startAt);
        const { appointment: appt, patientId, patientCreated, pendingSync, fallbackRequest, smsSent } = await bookAppointment({
          clinicId: clinic.id, patientId: onFile?.id, patientPhone: bookPhone,
          firstName: mayEdit || !onFile?.firstName ? a.firstName : undefined,
          lastName: mayEdit || !onFile?.lastName ? a.lastName : undefined,
          email: mayEdit ? a.email : undefined,
          startAt: a.startAt,
          endAt: offered?.endAt,
          serviceId: a.serviceId,
          providerId: a.providerId ?? offered?.providerId ?? undefined,
          nexProviderId: offered?.nexProviderId,
          nexOperatoryId: offered?.nexOperatoryId,
          reason: a.reason,
          smsConsent: mayEdit || !onFile ? a.smsConsent : undefined,
          // Only when the caller said yes to calls about their visit, including automated calls (TCPA)
          callConsent: a.callConsent === true && mayEdit ? true : undefined,
          dateOfBirth: a.dateOfBirth,
          insurance: mayEdit ? a.insurance : undefined,
          allowEditExisting: mayEdit,
          source: call.direction === "INBOUND" ? "AI_CALL" : "AI_OUTBOUND",
        });
        // P0-1: Never auto-verify an existing patient on booking; only a brand-new patient created in this call
        const callPatch: Record<string, any> = { patientId };
        if (patientCreated && !call.verifiedPatientId) {
          callPatch.verifiedPatientId = patientId;
          callPatch.verifiedAt = new Date();
        }
        await db.update(schema.calls).set(callPatch).where(eq(schema.calls.id, call.id));
        await setOutcome(call.id, "BOOKED", appt.id);
        // CRM: move an open lead to "Appointment booked", or add new patients as a contact
        const when = speakable(appt.startAt, tz);
        const openLead = await openLeadForPhone(clinic.id, bookPhone);
        if (openLead) {
          if (["NEW", "CONTACTED"].includes(openLead.status)) await setStage(openLead, "APPT", "AI receptionist");
          await logActivity(openLead, "APPT", `AI booked an appointment for ${when}.`, "AI receptionist");
        } else {
          const p = await db.query.patients.findFirst({ where: eq(schema.patients.id, appt.patientId) });
          if (p?.isNew) {
            await createLead({
              clinicId: clinic.id, phone: bookPhone, patientId: p.id, name: [a.firstName, a.lastName].filter(Boolean).join(" "),
              interest: a.reason ?? "New patient visit", source: call.direction === "INBOUND" ? "AI call" : "AI outbound", stage: "APPT",
              tags: ["New patient"], actor: "AI receptionist", activity: { type: "APPT", text: `AI booked an appointment for ${when}.` },
            });
          }
        }
        await log("BOOKED", appt.id);
        if (pendingSync) {
          return res.json({
            ok: true,
            pendingSync: true,
            appointmentId: appt.id,
            when: speakable(appt.startAt, tz),
            confirmationText: false,
            note: "Booking submitted to the PMS and syncing now. Do NOT say it is already confirmed — say: 'Your appointment request is in, you'll get a text confirmation shortly.'",
          });
        }
        if (fallbackRequest) {
          return res.json({
            ok: true,
            fallbackRequest: true,
            appointmentId: appt.id,
            when: speakable(appt.startAt, tz),
            confirmationText: false,
            note: "Live PMS was unavailable; booking request was saved for the front desk. Say: 'Let me take your details, our team will confirm your time by text.'",
          });
        }
        // Tell the AI whether a confirmation text is actually going out, so it never promises one that won't arrive
        const booked = await db.query.patients.findFirst({ where: eq(schema.patients.id, appt.patientId) });
        const textSent = smsSent !== undefined ? smsSent : !!(clinic.smsEnabled && booked?.smsConsent && !booked.smsOptOut);
        return res.json({
          ok: true, appointmentId: appt.id, when: speakable(appt.startAt, tz), confirmationText: textSent,
          note: textSent ? "A confirmation text is going to their phone." : "No text will be sent (no text consent or texts are off). Don't mention a text.",
        });
      } catch (e) {
        if (e instanceof HttpError && e.status === 409) return res.json({ ok: false, error: "That time was just taken. Check availability again and offer other times." });
        throw e;
      }
    }

    case "verify_caller": {
      // Caller ID can be spoofed: strict two-factor check (firstName + dateOfBirth) with cross-call lockout.
      const a = z.object({
        firstName: z.string().min(1).max(60),
        lastName: z.string().max(60).optional(),
        dateOfBirth: z.string().max(40).optional(),
      }).parse(args);
      if (!phone) return res.json({ verified: false });
      if (call.verifiedPatientId) return res.json({ verified: true });
      const dob = normalizeDob(a.dateOfBirth);
      if (!dob) {
        return res.json({ ok: false, error: "need first name and date of birth" });
      }
      const pHash = phoneHash(clinic.id, phone);
      const now = Date.now();
      const dayAgo = new Date(now - 24 * 3600_000);
      const lockCutoff = new Date(now - VERIFY_LOCK_MINUTES * 60_000);

      // Check phone lock BEFORE comparing any patient record
      const recentPhoneFails = await db.query.verifyAttempts.findMany({
        where: and(
          eq(schema.verifyAttempts.clinicId, clinic.id),
          eq(schema.verifyAttempts.phoneHash, pHash),
          eq(schema.verifyAttempts.ok, false),
          gte(schema.verifyAttempts.at, dayAgo),
        ),
        orderBy: (v, { desc }) => [desc(v.at)],
      });
      if (recentPhoneFails.length >= MAX_VERIFY_ATTEMPTS && recentPhoneFails[0].at >= lockCutoff) {
        return res.json({ verified: false, locked: true });
      }

      const candidates = await db.query.patients.findMany({
        where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, phone)),
      });
      const h = dobHash(dob);
      const match = candidates.find((c) => sameName(c.firstName, a.firstName) && c.dobHash && hashesEqual(c.dobHash, h));

      if (match) {
        const recentPatientFails = await db.query.verifyAttempts.findMany({
          where: and(
            eq(schema.verifyAttempts.patientId, match.id),
            eq(schema.verifyAttempts.ok, false),
            gte(schema.verifyAttempts.at, dayAgo),
          ),
          orderBy: (v, { desc }) => [desc(v.at)],
        });
        if (recentPatientFails.length >= MAX_VERIFY_ATTEMPTS && recentPatientFails[0].at >= lockCutoff) {
          return res.json({ verified: false, locked: true });
        }
      }

      await db.insert(schema.verifyAttempts).values({
        clinicId: clinic.id,
        phoneHash: pHash,
        patientId: match?.id ?? null,
        callId: call.id,
        ok: !!match,
      });

      if (!match) {
        await log("IDENTITY_MISMATCH");
        if (recentPhoneFails.length + 1 >= MAX_VERIFY_ATTEMPTS) {
          await notifyClinic(clinic.id, "SECURITY", "Caller failed identity check", "A caller could not verify their identity after repeated attempts. Review the call in the dashboard.", `/calls/${call.id}`);
          return res.json({ verified: false, locked: true });
        }
        return res.json({ verified: false });
      }

      await db.update(schema.calls).set({ verifiedPatientId: match.id, verifiedAt: new Date(), patientId: match.id }).where(eq(schema.calls.id, call.id));
      await log("IDENTITY_VERIFIED");
      return res.json({ verified: true });
    }

    case "find_my_appointments": {
      if (!phone) return res.json({ appointments: [], message: "Caller ID unavailable. Offer to have the front desk call back." });
      if (!call.verifiedPatientId) return res.json({ appointments: [], message: "Verify the caller first with verify_caller. Do not share any details yet." });
      const [appointments, lastVisit] = await Promise.all([
        upcomingFor(clinic.id, call.verifiedPatientId, tz),
        lastVisitFor(clinic.id, call.verifiedPatientId, tz),
      ]);
      return res.json({ appointments, lastVisit });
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
      // "Stop calling me" / "take me off your list" — honored across ALL patients on this phone (C-5).
      const optPhone = phone ?? (call.patientId
        ? (await db.query.patients.findFirst({ where: eq(schema.patients.id, call.patientId), columns: { phone: true } }))?.phone ?? null
        : null);
      if (optPhone) {
        await db.update(schema.patients).set({ callOptOut: true, callConsent: false })
          .where(and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, optPhone)));
        await db.insert(schema.phoneOptouts).values({ clinicId: clinic.id, phone: optPhone, channel: "CALL" }).onConflictDoNothing();
        const phonePatients = await db.query.patients.findMany({
          where: and(eq(schema.patients.clinicId, clinic.id), eq(schema.patients.phone, optPhone)),
          columns: { id: true },
        });
        const ids = phonePatients.map((x) => x.id);
        if (ids.length) {
          await db.update(schema.outboundTasks).set({ status: "CANCELLED", lastError: "phone opted out of calls" })
            .where(and(inArray(schema.outboundTasks.patientId, ids), eq(schema.outboundTasks.status, "PENDING"), eq(schema.outboundTasks.channel, "CALL")));
        }
        await db.insert(schema.consentEvents).values({
          clinicId: clinic.id, patientId: call.patientId, phone: optPhone, channel: "CALL", action: "REVOKE", source: "AI_CALL", callId: call.id,
        });
      }
      await log("CALL_OPT_OUT");
      return res.json({ ok: true });
    }

    case "reschedule_appointment": {
      const a = z.object({ appointmentId: z.string(), newStartAt: z.string() }).parse(args);
      const old = await ownedAppointment(call, clinic.id, phone, a.appointmentId);
      if (["CANCELLED", "RESCHEDULED"].includes(old.status)) {
        return res.json({ ok: false, error: "That appointment is no longer active. Check upcoming visits with find_my_appointments or book a new time." });
      }
      try {
        const offered = takeOfferedSlot(call.id, a.newStartAt);
        const { appointment: appt, pendingSync, fallbackRequest } = await bookAppointment({
          clinicId: clinic.id, patientId: old.patientId, patientPhone: old.patient.phone, startAt: a.newStartAt, endAt: offered?.endAt,
          serviceId: old.serviceId, providerId: old.providerId ?? offered?.providerId ?? undefined,
          nexProviderId: offered?.nexProviderId, nexOperatoryId: offered?.nexOperatoryId,
          reason: old.reason ?? undefined, rescheduledFromId: old.id,
          source: call.direction === "INBOUND" ? "AI_CALL" : "AI_OUTBOUND",
        });
        await setOutcome(call.id, "RESCHEDULED", appt.id);
        await log("RESCHEDULED", appt.id);
        return res.json({ ok: true, appointmentId: appt.id, when: speakable(appt.startAt, tz), pendingSync: !!pendingSync, fallbackRequest: !!fallbackRequest });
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
      const nameParts = a.name?.trim().split(/\s+/).filter(Boolean) ?? [];
      const patient = await upsertPatient(clinic.id, leadPhone, {
        firstName: nameParts[0] || undefined,
        lastName: nameParts.slice(1).join(" ") || undefined,
      });
      if (!call.patientId && leadPhone === phone) {
        await db.update(schema.calls).set({ patientId: patient.id }).where(eq(schema.calls.id, call.id));
      }
      const existing = await openLeadForPhone(clinic.id, leadPhone);
      let leadId: string;
      if (existing) {
        await logActivity(existing, "CALL", `AI call: ${a.interest}`, "AI receptionist");
        await addTask(existing, { title: `Call back: ${a.interest}`.slice(0, 120), dueInMinutes: 60 });
        leadId = existing.id;
      } else {
        const lead = await createLead({
          clinicId: clinic.id, patientId: patient.id, name: a.name, phone: leadPhone, interest: a.interest,
          source: call.direction === "INBOUND" ? "AI call" : "AI outbound", actor: "AI receptionist",
          activity: { type: "CALL", text: `AI call: ${a.interest}` },
          task: { title: `Call back: ${a.interest}`.slice(0, 120), dueInMinutes: 60 },
        });
        leadId = lead.id;
      }
      if (!call.outcome) await setOutcome(call.id, "LEAD");
      await notifyClinic(clinic.id, "NEW_LEAD", "New inquiry captured", "The AI receptionist captured a new inquiry. Open the CRM to follow up.", `/crm`);
      await log("LEAD", leadId);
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
      await maybeAskForReview(clinic, call.patientId, a.rating);
      await log("FEEDBACK");
      return res.json({ ok: true });
    }

    case "transfer_requested": {
      const a = z.object({ reason: z.string().max(200).optional() }).parse(args);
      const nowLocal = DateTime.now().setZone(tz);
      const wins = openWindows(clinic.businessHours, nowLocal.toISODate()!, tz);
      const isOpen = wins.some(([s, e]) => nowLocal >= s && nowLocal < e);
      if (!isOpen) {
        return res.json({ ok: false, closed: true, transferNumber: null, message: "The office is currently closed. Apologize and offer to take a message with save_inquiry." });
      }
      await setOutcome(call.id, "TRANSFERRED");
      await notifyClinic(clinic.id, "TRANSFER", "Call transferred to staff", "The AI is transferring a caller to your line now.");
      await log("TRANSFER");
      return res.json({ ok: true, transferNumber: clinic.transferNumber, reason: a.reason });
    }

    default:
      throw notFound(`Unknown tool ${name}`);
  }
}));

/** Save AI summary asynchronously after /calls/:id/end has already persisted transcript/outcome. */
internalRouter.post("/calls/:id/summary", ah(async (req, res) => {
  const b = z.object({ summary: z.string().min(1).max(2000) }).parse(req.body);
  const [updated] = await db.update(schema.calls).set({ summaryEnc: encrypt(b.summary) }).where(eq(schema.calls.id, req.params.id)).returning({ id: schema.calls.id });
  if (!updated) throw notFound("Call not found");
  res.json({ ok: true });
}));

/** Call ended: store encrypted transcript + summary. */
internalRouter.post("/calls/:id/end", ah(async (req, res) => {
  const b = z.object({
    transcript: z.string().nullish(),
    summary: z.string().nullish(),
    outcome: z.string().nullish(),
    durationSec: z.number().int().nullish(),
    quality: z.object({
      turns: z.number().int().min(0), maxReplyMs: z.number().int().min(0), slowReplies: z.number().int().min(0),
      toolFailures: z.number().int().min(0), responseFailures: z.number().int().min(0), slowTools: z.number().int().min(0),
    }).partial().nullish(),
  }).parse(req.body);
  const call = await db.query.calls.findFirst({ where: eq(schema.calls.id, req.params.id) });
  if (!call) throw notFound();
  const q = b.quality ?? null;
  const reasons = q ? [
    q.toolFailures && `${q.toolFailures} failed lookup(s)`,
    q.responseFailures && `${q.responseFailures} failed repl(ies)`,
    q.slowReplies && `${q.slowReplies} slow repl(ies), max ${q.maxReplyMs} ms`,
    q.slowTools && `${q.slowTools} slow lookup(s)`,
  ].filter(Boolean) as string[] : [];
  const dur = b.durationSec ?? Math.round((Date.now() - call.startedAt.getTime()) / 1000);
  await db.update(schema.calls).set({
    endedAt: new Date(),
    durationSec: dur,
    transcriptEnc: encrypt(b.transcript),
    summaryEnc: encrypt(b.summary),
    outcome: call.outcome ?? b.outcome ?? "INFO",
    qualityJson: q as Record<string, number> | null,
    needsReview: reasons.length > 0,
  }).where(eq(schema.calls.id, call.id));
  // Ops alert without any patient data: which clinic and call, and what went wrong
  if (reasons.length) void alert(`call-quality-${call.clinicId}`, `Call needs review (clinic ${call.clinicId}, call ${call.id}): ${reasons.join(", ")}`, 15);
  await missedCallTextBack(call, b.durationSec ?? null);
  const finalOutcome = call.outcome ?? b.outcome ?? "INFO";
  if (call.taskId && (dur >= 10 || ["BOOKED", "RESCHEDULED", "FEEDBACK", "LEAD"].includes(finalOutcome))) {
    await transitionTask(call.taskId, ["IN_PROGRESS"], "DONE");
  }
  res.json({ ok: true });
}));

const NOT_MISSED = new Set(["BOOKED", "RESCHEDULED", "CANCELLED", "TRANSFERRED", "LEAD", "FEEDBACK"]);

/**
 * Missed-call text-back (clinic setting, off by default): an inbound caller who hung up within 20 seconds
 * without booking gets one text inviting them to call back or reply. At most one per number per day,
 * and never to anyone who replied STOP.
 */
async function missedCallTextBack(call: typeof schema.calls.$inferSelect, durationSec: number | null) {
  try {
    if (call.direction !== "INBOUND" || call.purpose !== "RECEPTION") return;
    const fresh = await db.query.calls.findFirst({ where: eq(schema.calls.id, call.id) });
    if (!fresh || NOT_MISSED.has(fresh.outcome ?? "")) return;
    if ((durationSec ?? fresh.durationSec ?? 0) > 20) return;
    const clinic = await getClinic(call.clinicId);
    if (!clinic.missedCallTextBack || !clinic.smsEnabled) return;
    const phone = normalizeUsPhone(call.fromNumber);
    if (!phone) return;
    // X-3: never create a ghost patient row for a missed call
    const lookup = await findPatientForPhone(clinic.id, phone, {});
    const patient = lookup.kind === "match" ? lookup.patient : lookup.kind === "ambiguous" ? lookup.candidates[0] : null;
    if (!patient || patient.smsOptOut || !patient.smsConsent) return;
    const recent = await db.query.smsMessages.findFirst({
      where: and(eq(schema.smsMessages.patientId, patient.id), eq(schema.smsMessages.purpose, "MISSED_CALL"),
        gte(schema.smsMessages.createdAt, new Date(Date.now() - 86400_000))),
    });
    if (recent) return;
    await sendSms(clinic, patient, `${clinic.name}: sorry we missed you! Call us back any time at ${formatUsPhone(clinic.aiPhoneNumber)}, or reply here and we'll help you book.`, "MISSED_CALL", { skipConsentCheck: true });
  } catch (e) {
    console.error("[missed-call text-back]", (e as Error).message);
  }
}

/** Call recording from the voice agent (WAV). Stored encrypted; skipped if the clinic turned recordings off. */
internalRouter.post("/calls/:id/recording", express.raw({ type: "audio/wav", limit: "40mb" }), ah(async (req, res) => {
  const call = await db.query.calls.findFirst({ where: eq(schema.calls.id, req.params.id), with: { clinic: true } });
  if (!call) throw notFound();
  if (!call.clinic.recordCalls) return res.json({ ok: true, stored: false });
  const body = req.body as Buffer;
  if (!Buffer.isBuffer(body) || body.length < 44) throw badRequest("Expected a WAV body");
  const { rel, seconds } = await saveRecording(call.clinicId, call.id, body);
  await db.update(schema.calls).set({ recordingPath: rel, recordingSeconds: seconds }).where(eq(schema.calls.id, call.id));
  res.json({ ok: true, stored: true, seconds });
}));

/** Outbound call couldn't connect (no answer / busy / failed). */
internalRouter.post("/tasks/:id/result", ah(async (req, res) => {
  const b = z.object({ status: z.enum(["NO_ANSWER", "FAILED", "DONE"]), error: z.string().nullish() }).parse(req.body);
  const task = await db.query.outboundTasks.findFirst({ where: eq(schema.outboundTasks.id, req.params.id) });
  if (!task) throw notFound();
  if (b.status === "DONE") {
    await transitionTask(task.id, ["IN_PROGRESS", "PENDING"], "DONE");
  } else {
    await retryOrFail(task, b.error ?? b.status, 20 * 3600_000);
  }
  res.json({ ok: true });
}));
