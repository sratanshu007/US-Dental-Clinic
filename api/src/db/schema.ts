// Dental AI Receptionist — database schema (Drizzle ORM, PostgreSQL)
//
// HIPAA notes:
//  * Run PostgreSQL with encryption at rest (e.g. AWS RDS encrypted, under a signed AWS BAA).
//  * Free-text fields that may hold health details (notes, transcripts, summaries, feedback,
//    SMS bodies) are additionally encrypted in the app (AES-256-GCM) — columns ending in "Enc".

import { createId } from "@paralleldrive/cuid2";
import {
  pgTable, pgEnum, text, integer, boolean, timestamp, jsonb, index, uniqueIndex,
} from "drizzle-orm/pg-core";

const id = () => text("id").primaryKey().$defaultFn(() => createId());
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date());

export const roleEnum = pgEnum("role", ["SUPER_ADMIN", "CLINIC_OWNER", "CLINIC_STAFF"]);
export const apptStatusEnum = pgEnum("appointment_status", [
  "BOOKED", "CONFIRMED", "SHOWED", "NO_SHOW", "CANCELLED", "RESCHEDULED",
]);
export const bookingSourceEnum = pgEnum("booking_source", ["AI_CALL", "AI_OUTBOUND", "SMS", "STAFF"]);
export const callDirectionEnum = pgEnum("call_direction", ["INBOUND", "OUTBOUND"]);
export const callPurposeEnum = pgEnum("call_purpose", ["RECEPTION", "NO_SHOW_REBOOK", "FEEDBACK", "RECALL"]);
export const taskStatusEnum = pgEnum("task_status", ["PENDING", "IN_PROGRESS", "DONE", "FAILED", "CANCELLED"]);
// CRM pipeline stages
export const leadStatusEnum = pgEnum("lead_status", ["NEW", "CONTACTED", "APPT", "PLAN", "WON", "LOST"]);
export const crmActivityEnum = pgEnum("crm_activity_type", ["CALL", "SMS", "EMAIL", "NOTE", "APPT", "STAGE", "TASK", "CREATED"]);
export const crmTaskTypeEnum = pgEnum("crm_task_type", ["CALL", "TEXT", "EMAIL", "OTHER"]);
// FULL: texts include the appointment day/time. LINK: texts carry only a secure link (details stay on our server).
export const smsStyleEnum = pgEnum("sms_style", ["FULL", "LINK"]);
export const patientLinkPurposeEnum = pgEnum("patient_link_purpose", ["BOOKED", "REMINDER", "CONFIRMED"]);
export const channelEnum = pgEnum("channel", ["CALL", "SMS"]);
// Subscription plan: decides minutes included and which features are on.
export const planEnum = pgEnum("plan", ["STARTER", "GROWTH", "PRO"]);
// TRIAL/MANUAL = no card on file (founding clinics, invoices); PAST_DUE keeps working with a warning; CANCELED stops the AI.
export const billingStatusEnum = pgEnum("billing_status", ["TRIAL", "MANUAL", "ACTIVE", "PAST_DUE", "CANCELED"]);
export const pmsTypeEnum = pgEnum("pms_type", ["NONE", "OPEN_DENTAL", "NEXHEALTH"]);

export interface NexhealthMasterCache {
  providers: Array<{ id: string; name: string }>;
  appointmentTypes: Array<{ id: string; name: string; minutes?: number }>;
  operatories: Array<{ id: string; name: string }>;
  refreshedAt?: string;
}

/** { mon: [["09:00","17:00"]], tue: [...], ... } — an empty list means closed that day. */
export type BusinessHours = Record<"mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun", [string, string][]>;

export const clinics = pgTable("clinics", {
  id: id(),
  name: text("name").notNull(),
  aiPhoneNumber: text("ai_phone_number").notNull().unique(), // Plivo number, E.164
  transferNumber: text("transfer_number"), // staff line for live transfer / emergencies
  timezone: text("timezone").notNull().default("America/Chicago"),
  address: text("address"),
  website: text("website"),
  businessHours: jsonb("business_hours").$type<BusinessHours>().notNull(),
  slotMinutes: integer("slot_minutes").notNull().default(30),
  aiEnabled: boolean("ai_enabled").notNull().default(true),
  aiGreeting: text("ai_greeting"),
  aiExtraInstructions: text("ai_extra_instructions"), // insurance, parking, pricing policy...
  smsEnabled: boolean("sms_enabled").notNull().default(true),
  smsStyle: smsStyleEnum("sms_style").notNull().default("LINK"),
  reminderHoursBefore: integer("reminder_hours_before").notNull().default(24),
  noShowFollowUp: boolean("no_show_follow_up").notNull().default(true),
  noShowDelayMinutes: integer("no_show_delay_minutes").notNull().default(120),
  autoNoShowAfterMinutes: integer("auto_no_show_after_minutes"), // null = staff marks manually
  feedbackEnabled: boolean("feedback_enabled").notNull().default(true),
  feedbackChannel: channelEnum("feedback_channel").notNull().default("CALL"),
  feedbackDelayMinutes: integer("feedback_delay_minutes").notNull().default(180),
  callingHoursStart: text("calling_hours_start").notNull().default("09:00"),
  callingHoursEnd: text("calling_hours_end").notNull().default("19:00"),
  dailyReportTime: text("daily_report_time").notNull().default("19:00"),
  lastDailyReportDate: text("last_daily_report_date"),
  taskDigestTime: text("task_digest_time").notNull().default("09:00"),
  lastTaskDigestDate: text("last_task_digest_date"),
  retentionDays: integer("retention_days").notNull().default(90),
  // Texts go out only for a booked appointment (confirmation + reminders). No "we missed you" / feedback texts.
  smsOnlyBooked: boolean("sms_only_booked").notNull().default(true),
  // v5: what the AI may say about insurance, clinic-specific booking rules, review link, recordings, missed-call texts
  insuranceAccepted: text("insurance_accepted"), // e.g. "Delta Dental, Cigna, MetLife (in network). Aetna out of network."
  clinicRules: text("clinic_rules"), // e.g. "New-patient emergencies go to staff. Dr. Carter doesn't do implants on Fridays."
  googleReviewUrl: text("google_review_url"), // sent after a 4-5 star feedback, if the patient agreed to texts
  recordCalls: boolean("record_calls").notNull().default(true),
  missedCallTextBack: boolean("missed_call_text_back").notNull().default(false),
  // v6: recall calls (Growth+), Spanish (Pro), Razorpay billing, setup wizard
  recallEnabled: boolean("recall_enabled").notNull().default(false),
  recallMonths: integer("recall_months").notNull().default(6),
  recallDailyLimit: integer("recall_daily_limit").notNull().default(25),
  spanishEnabled: boolean("spanish_enabled").notNull().default(false),
  razorpaySubscriptionId: text("razorpay_subscription_id"),
  setupProgress: jsonb("setup_progress").$type<Record<string, boolean>>().notNull().default({}),
  setupCompletedAt: timestamp("setup_completed_at", { withTimezone: true }),
  tenDlcInfo: jsonb("ten_dlc_info").$type<Record<string, string>>(),
  active: boolean("active").notNull().default(true),
  // Plan + billing
  plan: planEnum("plan").notNull().default("GROWTH"),
  minutesIncluded: integer("minutes_included"), // null = plan default
  overageCentsPerMin: integer("overage_cents_per_min").notNull().default(15),
  billingStatus: billingStatusEnum("billing_status").notNull().default("TRIAL"),
  billingEmail: text("billing_email"),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  usageAlertPeriod: text("usage_alert_period"), // "YYYY-MM" when the 80% alert was sent
  // Practice management software (PMS) sync
  pmsType: pmsTypeEnum("pms_type").notNull().default("NONE"),
  pmsCustomerKeyEnc: text("pms_customer_key_enc"),
  pmsClinicNum: integer("pms_clinic_num"), // Open Dental ClinicNum (multi-location offices), optional
  pmsOperatoryNum: integer("pms_operatory_num"), // operatory new AI bookings go into (Open Dental)
  pmsProviderMap: jsonb("pms_provider_map").$type<Record<string, number | string>>().notNull().default({}), // our providerId -> ProvNum or NexHealth provider id
  // NexHealth Synchronizer settings (per clinic)
  pmsSubdomain: text("pms_subdomain"),
  pmsLocationId: text("pms_location_id"),
  pmsOperatoryId: text("pms_operatory_id"),
  pmsSyncEnabled: boolean("pms_sync_enabled").notNull().default(false),
  pmsServiceMap: jsonb("pms_service_map").$type<Record<string, string>>().notNull().default({}), // our serviceId -> NexHealth appointment_type_id
  pmsWebhookSubscribedAt: timestamp("pms_webhook_subscribed_at", { withTimezone: true }),
  pmsMasterCacheJson: jsonb("pms_master_cache_json").$type<NexhealthMasterCache>(),
  pmsLastSyncAt: timestamp("pms_last_sync_at", { withTimezone: true }),
  pmsSyncError: text("pms_sync_error"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const users = pgTable("users", {
  id: id(),
  clinicId: text("clinic_id").references(() => clinics.id),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  role: roleEnum("role").notNull(),
  totpSecretEnc: text("totp_secret_enc"),
  totpEnabled: boolean("totp_enabled").notNull().default(false),
  active: boolean("active").notNull().default(true),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  // Security: bumping tokenVersion instantly invalidates every access token for this user
  tokenVersion: integer("token_version").notNull().default(0),
  failedLogins: integer("failed_logins").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }),
  createdAt: createdAt(),
});

export const sessions = pgTable("sessions", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  refreshHash: text("refresh_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  ip: text("ip"),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
});

export const pushTokens = pgTable("push_tokens", {
  id: id(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  platform: text("platform"),
  createdAt: createdAt(),
});

export const providers = pgTable("providers", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  name: text("name").notNull(),
  title: text("title"),
  active: boolean("active").notNull().default(true),
});

export const services = pgTable("services", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  name: text("name").notNull(),
  durationMin: integer("duration_min").notNull().default(30),
  description: text("description"),
  active: boolean("active").notNull().default(true),
});

export const clinicSlots = pgTable(
  "clinic_slots",
  {
    id: id(),
    clinicId: text("clinic_id").notNull().references(() => clinics.id, { onDelete: "cascade" }),
    date: text("date").notNull(), // YYYY-MM-DD in clinic timezone
    time: text("time").notNull(), // HH:mm (24h) in clinic timezone
    capacity: integer("capacity").notNull().default(2),
    isOpen: boolean("is_open").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("clinic_slots_clinic_date_time_idx").on(t.clinicId, t.date, t.time),
    index("clinic_slots_clinic_date_idx").on(t.clinicId, t.date),
  ],
);

export const providerBlocks = pgTable("provider_blocks", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id, { onDelete: "cascade" }),
  providerId: text("provider_id").references(() => providers.id, { onDelete: "cascade" }), // null = whole clinic
  startAt: timestamp("start_at", { withTimezone: true }).notNull(),
  endAt: timestamp("end_at", { withTimezone: true }).notNull(),
  reason: text("reason"),
  createdAt: createdAt(),
}, (t) => [index("provider_blocks_clinic_start").on(t.clinicId, t.startAt)]);

export const waitlist = pgTable("waitlist", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id, { onDelete: "cascade" }),
  patientId: text("patient_id").notNull().references(() => patients.id, { onDelete: "cascade" }),
  serviceId: text("service_id").references(() => services.id, { onDelete: "set null" }),
  preferredDate: text("preferred_date"), // YYYY-MM-DD or null = any day
  notes: text("notes"),
  status: text("status").notNull().default("WAITING"), // WAITING | NOTIFIED | BOOKED
  createdAt: createdAt(),
}, (t) => [index("waitlist_clinic_status").on(t.clinicId, t.status)]);

export const patients = pgTable("patients", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  phone: text("phone").notNull(),
  firstName: text("first_name"),
  lastName: text("last_name"),
  email: text("email"),
  isNew: boolean("is_new").notNull().default(true),
  smsConsent: boolean("sms_consent").notNull().default(false),
  callConsent: boolean("call_consent").notNull().default(false),
  smsOptOut: boolean("sms_opt_out").notNull().default(false),
  // Automated-call consent record (TCPA): when and how it was given, and opt-outs
  callConsentAt: timestamp("call_consent_at", { withTimezone: true }),
  callConsentSource: text("call_consent_source"), // AI_CALL, STAFF, FORM, SMS
  callOptOut: boolean("call_opt_out").notNull().default(false),
  // Identity check on calls. Only an HMAC of the date of birth is searchable; the value itself is encrypted.
  dobHash: text("dob_hash"),
  dobEnc: text("dob_enc"),
  insuranceEnc: text("insurance_enc"), // "Carrier / member name" as the caller said it
  pmsPatNum: integer("pms_pat_num"),
  pmsPatientId: text("pms_patient_id"), // NexHealth patient id
  guarantorId: text("guarantor_id"),
  lastVisitAt: timestamp("last_visit_at", { withTimezone: true }), // set when a visit is marked "came", or imported
  recallLastAt: timestamp("recall_last_at", { withTimezone: true }), // last recall call/text, so we don't repeat too soon
  notesEnc: text("notes_enc"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("patients_clinic_phone_idx").on(t.clinicId, t.phone)]);

export const appointments = pgTable("appointments", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  patientId: text("patient_id").notNull().references(() => patients.id),
  providerId: text("provider_id").references(() => providers.id),
  serviceId: text("service_id").references(() => services.id),
  startAt: timestamp("start_at", { withTimezone: true }).notNull(),
  endAt: timestamp("end_at", { withTimezone: true }).notNull(),
  status: apptStatusEnum("status").notNull().default("BOOKED"),
  source: bookingSourceEnum("source").notNull().default("STAFF"),
  reason: text("reason"),
  reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
  reminderClaimId: text("reminder_claim_id"),
  reminderClaimedAt: timestamp("reminder_claimed_at", { withTimezone: true }),
  reminderAttempts: integer("reminder_attempts").notNull().default(0),
  reminderNextAt: timestamp("reminder_next_at", { withTimezone: true }),
  reminderSkippedReason: text("reminder_skipped_reason"),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }),
  rescheduledFromId: text("rescheduled_from_id"),
  pmsAptNum: integer("pms_apt_num"),
  pmsAppointmentId: text("pms_appointment_id"), // NexHealth appointment id
  pmsForeignId: text("pms_foreign_id"), // real PMS id once NexHealth webhook confirms sync
  pmsSyncStatus: text("pms_sync_status"), // PENDING_SYNC | CONFIRMED | FAILED | TIMED_OUT
  pmsSyncedAt: timestamp("pms_synced_at", { withTimezone: true }),
  pmsError: text("pms_error"),
  confirmationSmsSentAt: timestamp("confirmation_sms_sent_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index("appointments_clinic_start").on(t.clinicId, t.startAt),
  index("appointments_pms_appt_idx").on(t.pmsAppointmentId),
]);

export const calls = pgTable("calls", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  patientId: text("patient_id").references(() => patients.id),
  appointmentId: text("appointment_id").references(() => appointments.id),
  taskId: text("task_id"),
  plivoCallUuid: text("plivo_call_uuid"),
  direction: callDirectionEnum("direction").notNull(),
  purpose: callPurposeEnum("purpose").notNull().default("RECEPTION"),
  fromNumber: text("from_number").notNull(),
  toNumber: text("to_number").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  durationSec: integer("duration_sec"),
  outcome: text("outcome"), // BOOKED, RESCHEDULED, CANCELLED, INFO, LEAD, TRANSFERRED, FEEDBACK, NO_ANSWER
  summaryEnc: text("summary_enc"),
  transcriptEnc: text("transcript_enc"),
  // Caller identity check (needed before the AI reads out or changes an existing appointment)
  verifiedPatientId: text("verified_patient_id"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  verifyAttempts: integer("verify_attempts").notNull().default(0),
  // v5: call quality (slow replies, failed lookups) and the encrypted recording file
  qualityJson: jsonb("quality_json").$type<Record<string, number>>(),
  needsReview: boolean("needs_review").notNull().default(false),
  recordingPath: text("recording_path"),
  recordingSeconds: integer("recording_seconds"),
  pmsSlotLookups: integer("pms_slot_lookups").notNull().default(0),
}, (t) => [index("calls_clinic_started").on(t.clinicId, t.startedAt)]);

/** CRM contact / deal. Every AI inquiry lands here. */
export const leads = pgTable("leads", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  patientId: text("patient_id").references(() => patients.id),
  name: text("name"),
  phone: text("phone").notNull(),
  email: text("email"),
  interest: text("interest"),
  status: leadStatusEnum("status").notNull().default("NEW"),
  source: text("source").notNull().default("AI call"), // AI call, AI SMS, Website, Google Ads, Referral, Walk-in, Other
  value: integer("value").notNull().default(0), // estimated deal value in USD
  ownerId: text("owner_id").references(() => users.id),
  tags: jsonb("tags").$type<string[]>().notNull().default([]),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("leads_clinic_status").on(t.clinicId, t.status)]);

export const crmActivities = pgTable("crm_activities", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  leadId: text("lead_id").notNull().references(() => leads.id, { onDelete: "cascade" }),
  type: crmActivityEnum("type").notNull(),
  textEnc: text("text_enc"), // may contain health details -> encrypted
  actor: text("actor").notNull(), // user name, "AI receptionist", "system"
  userId: text("user_id"),
  createdAt: createdAt(),
}, (t) => [index("crm_activities_lead").on(t.leadId, t.createdAt)]);

export const crmTasks = pgTable("crm_tasks", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  leadId: text("lead_id").notNull().references(() => leads.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  type: crmTaskTypeEnum("type").notNull().default("CALL"),
  dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
  ownerId: text("owner_id").references(() => users.id),
  doneAt: timestamp("done_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("crm_tasks_clinic_due").on(t.clinicId, t.dueAt)]);

export const feedback = pgTable("feedback", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  patientId: text("patient_id").notNull().references(() => patients.id),
  appointmentId: text("appointment_id").references(() => appointments.id),
  rating: integer("rating"),
  commentEnc: text("comment_enc"),
  channel: channelEnum("channel").notNull(),
  createdAt: createdAt(),
});

export const smsMessages = pgTable("sms_messages", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  patientId: text("patient_id").references(() => patients.id),
  appointmentId: text("appointment_id").references(() => appointments.id),
  direction: text("direction").notNull(), // OUT | IN
  fromNumber: text("from_number").notNull(),
  toNumber: text("to_number").notNull(),
  bodyEnc: text("body_enc").notNull(),
  purpose: text("purpose"), // REMINDER, CONFIRMED, FEEDBACK_REQUEST, OPT_OUT, NO_SHOW, REPLY
  providerMessageId: text("provider_message_id"),
  status: text("status"),
  createdAt: createdAt(),
});

export const outboundTasks = pgTable("outbound_tasks", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  patientId: text("patient_id").notNull().references(() => patients.id),
  appointmentId: text("appointment_id").references(() => appointments.id),
  purpose: callPurposeEnum("purpose").notNull(),
  channel: channelEnum("channel").notNull().default("CALL"),
  status: taskStatusEnum("status").notNull().default("PENDING"),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(2),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
  lastError: text("last_error"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("tasks_status_next").on(t.status, t.nextAttemptAt)]);

export const notifications = pgTable("notifications", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  type: text("type").notNull(), // NEW_BOOKING, NEW_LEAD, DAILY_REPORT, NO_SHOW, FEEDBACK, TRANSFER
  title: text("title").notNull(), // never contains PHI
  body: text("body").notNull(), // never contains PHI
  link: text("link"),
  readAt: timestamp("read_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("notifications_clinic_created").on(t.clinicId, t.createdAt)]);

export const webhookNonces = pgTable("webhook_nonces", {
  nonce: text("nonce").primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

export const verifyAttempts = pgTable("verify_attempts", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  phoneHash: text("phone_hash").notNull(),
  patientId: text("patient_id").references(() => patients.id),
  callId: text("call_id").references(() => calls.id),
  ok: boolean("ok").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("verify_attempts_phone_at").on(t.clinicId, t.phoneHash, t.at),
  index("verify_attempts_patient_at").on(t.patientId, t.at),
]);

export const jobRuns = pgTable("job_runs", {
  name: text("name").primaryKey(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  error: text("error"),
});

export const consentEvents = pgTable("consent_events", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  patientId: text("patient_id").references(() => patients.id),
  phone: text("phone").notNull(),
  channel: text("channel").notNull(), // SMS | CALL
  action: text("action").notNull(), // GRANT | REVOKE
  source: text("source").notNull(), // AI_CALL | SMS_STOP | SMS_START | STAFF | FORM
  textShown: text("text_shown"),
  callId: text("call_id").references(() => calls.id),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("consent_events_phone_at").on(t.clinicId, t.phone, t.at)]);

export const phoneOptouts = pgTable("phone_optouts", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  phone: text("phone").notNull(),
  channel: text("channel").notNull(), // SMS | CALL
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("phone_optouts_uq").on(t.clinicId, t.phone, t.channel)]);

export const auditLogs = pgTable("audit_logs", {
  id: id(),
  userId: text("user_id"),
  clinicId: text("clinic_id"),
  actor: text("actor").notNull(), // user email | voice-agent | system | plivo
  action: text("action").notNull(),
  entity: text("entity"),
  entityId: text("entity_id"),
  ip: text("ip"),
  meta: jsonb("meta"),
  createdAt: createdAt(),
}, (t) => [index("audit_clinic_created").on(t.clinicId, t.createdAt)]);

/** Extra phone numbers (Pro plan: second location, Spanish line, marketing number). */
export const clinicNumbers = pgTable("clinic_numbers", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  number: text("number").notNull().unique(), // E.164
  label: text("label"),
  createdAt: createdAt(),
});

/** Busy times pulled from the clinic's PMS (Open Dental) so the AI never double-books. No patient data stored. */
export const pmsBusyBlocks = pgTable("pms_busy_blocks", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  pmsAptNum: integer("pms_apt_num").notNull(),
  providerId: text("provider_id"), // mapped from ProvNum; null = blocks every provider
  startAt: timestamp("start_at", { withTimezone: true }).notNull(),
  endAt: timestamp("end_at", { withTimezone: true }).notNull(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("pms_busy_clinic_apt").on(t.clinicId, t.pmsAptNum), index("pms_busy_clinic_start").on(t.clinicId, t.startAt)]);

/** Encrypted integration bearer tokens cached in PostgreSQL (e.g. NexHealth 55-min bearer token). */
export const integrationTokens = pgTable("integration_tokens", {
  key: text("key").primaryKey(),
  tokenEnc: text("token_enc").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  updatedAt: updatedAt(),
});

/** Deduplicated PMS webhook deliveries (NexHealth appointment_insertion.complete / .failed / .timed_out). */
export const pmsWebhookEvents = pgTable("pms_webhook_events", {
  id: id(),
  provider: text("provider").notNull().default("NEXHEALTH"),
  eventKey: text("event_key").notNull().unique(),
  eventName: text("event_name").notNull(),
  subdomain: text("subdomain"),
  externalId: text("external_id"),
  payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
  status: text("status").notNull().default("PENDING"), // PENDING | PROCESSED | FAILED | IGNORED
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  createdAt: createdAt(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
}, (t) => [index("pms_webhook_status_created").on(t.status, t.createdAt)]);

/** Non-PHI API/webhook usage metering for NexHealth ($0.10/call, $0.05/webhook) and latency/status monitoring. */
export const pmsCallLogs = pgTable("pms_call_logs", {
  id: id(),
  clinicId: text("clinic_id").references(() => clinics.id, { onDelete: "cascade" }),
  provider: text("provider").notNull().default("NEXHEALTH"),
  kind: text("kind").notNull(), // API_CALL | WEBHOOK
  endpoint: text("endpoint").notNull(), // path only, never query strings or PHI
  statusCode: integer("status_code"),
  latencyMs: integer("latency_ms"),
  ok: boolean("ok").notNull().default(true),
  costCents: integer("cost_cents").notNull().default(10),
  createdAt: createdAt(),
}, (t) => [index("pms_call_logs_clinic_created").on(t.clinicId, t.createdAt)]);

/** One row per clinic per month: minutes used, overage billed. */
export const usagePeriods = pgTable("usage_periods", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  period: text("period").notNull(), // YYYY-MM (clinic local)
  minutes: integer("minutes").notNull().default(0),
  includedMinutes: integer("included_minutes").notNull().default(0),
  overageMinutes: integer("overage_minutes").notNull().default(0),
  overageCents: integer("overage_cents").notNull().default(0),
  invoicedAt: timestamp("invoiced_at", { withTimezone: true }),
  stripeInvoiceItemId: text("stripe_invoice_item_id"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("usage_clinic_period").on(t.clinicId, t.period)]);

export type Clinic = typeof clinics.$inferSelect;
export type User = typeof users.$inferSelect;
export type Patient = typeof patients.$inferSelect;
export type Appointment = typeof appointments.$inferSelect;
export type Lead = typeof leads.$inferSelect;

// ---------------- relations (for db.query ... with) ----------------
import { relations } from "drizzle-orm";

/**
 * Secure links sent by SMS in LINK mode. The token itself is never stored, only its SHA-256.
 * The patient must answer a check question (last name) before any detail is shown.
 */
export const patientLinks = pgTable("patient_links", {
  id: id(),
  clinicId: text("clinic_id").notNull().references(() => clinics.id),
  patientId: text("patient_id").notNull().references(() => patients.id),
  appointmentId: text("appointment_id").references(() => appointments.id),
  purpose: patientLinkPurposeEnum("purpose").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  failedAttempts: integer("failed_attempts").notNull().default(0),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  sessionHash: text("session_hash"),
  sessionExpiresAt: timestamp("session_expires_at", { withTimezone: true }),
  openedAt: timestamp("opened_at", { withTimezone: true }),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  rescheduleRequestedAt: timestamp("reschedule_requested_at", { withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("patient_links_patient").on(t.patientId)]);

export const clinicsRelations = relations(clinics, ({ many }) => ({
  users: many(users), providers: many(providers), services: many(services), patients: many(patients),
}));
export const usersRelations = relations(users, ({ one, many }) => ({
  clinic: one(clinics, { fields: [users.clinicId], references: [clinics.id] }),
  sessions: many(sessions), pushTokens: many(pushTokens),
}));
export const sessionsRelations = relations(sessions, ({ one }) => ({ user: one(users, { fields: [sessions.userId], references: [users.id] }) }));
export const pushTokensRelations = relations(pushTokens, ({ one }) => ({ user: one(users, { fields: [pushTokens.userId], references: [users.id] }) }));
export const providersRelations = relations(providers, ({ one }) => ({ clinic: one(clinics, { fields: [providers.clinicId], references: [clinics.id] }) }));
export const servicesRelations = relations(services, ({ one }) => ({ clinic: one(clinics, { fields: [services.clinicId], references: [clinics.id] }) }));
export const clinicSlotsRelations = relations(clinicSlots, ({ one }) => ({ clinic: one(clinics, { fields: [clinicSlots.clinicId], references: [clinics.id] }) }));
export const patientsRelations = relations(patients, ({ one, many }) => ({
  clinic: one(clinics, { fields: [patients.clinicId], references: [clinics.id] }),
  appointments: many(appointments), calls: many(calls), feedback: many(feedback), leads: many(leads),
}));
export const appointmentsRelations = relations(appointments, ({ one }) => ({
  clinic: one(clinics, { fields: [appointments.clinicId], references: [clinics.id] }),
  patient: one(patients, { fields: [appointments.patientId], references: [patients.id] }),
  provider: one(providers, { fields: [appointments.providerId], references: [providers.id] }),
  service: one(services, { fields: [appointments.serviceId], references: [services.id] }),
}));
export const callsRelations = relations(calls, ({ one }) => ({
  clinic: one(clinics, { fields: [calls.clinicId], references: [clinics.id] }),
  patient: one(patients, { fields: [calls.patientId], references: [patients.id] }),
  appointment: one(appointments, { fields: [calls.appointmentId], references: [appointments.id] }),
}));
export const leadsRelations = relations(leads, ({ one, many }) => ({
  patient: one(patients, { fields: [leads.patientId], references: [patients.id] }),
  owner: one(users, { fields: [leads.ownerId], references: [users.id] }),
  activities: many(crmActivities),
  tasks: many(crmTasks),
}));
export const crmActivitiesRelations = relations(crmActivities, ({ one }) => ({ lead: one(leads, { fields: [crmActivities.leadId], references: [leads.id] }) }));
export const crmTasksRelations = relations(crmTasks, ({ one }) => ({
  lead: one(leads, { fields: [crmTasks.leadId], references: [leads.id] }),
  owner: one(users, { fields: [crmTasks.ownerId], references: [users.id] }),
}));
export const feedbackRelations = relations(feedback, ({ one }) => ({
  patient: one(patients, { fields: [feedback.patientId], references: [patients.id] }),
  appointment: one(appointments, { fields: [feedback.appointmentId], references: [appointments.id] }),
}));
export const outboundTasksRelations = relations(outboundTasks, ({ one }) => ({
  clinic: one(clinics, { fields: [outboundTasks.clinicId], references: [clinics.id] }),
  patient: one(patients, { fields: [outboundTasks.patientId], references: [patients.id] }),
  appointment: one(appointments, { fields: [outboundTasks.appointmentId], references: [appointments.id] }),
}));
export const patientLinksRelations = relations(patientLinks, ({ one }) => ({
  clinic: one(clinics, { fields: [patientLinks.clinicId], references: [clinics.id] }),
  patient: one(patients, { fields: [patientLinks.patientId], references: [patients.id] }),
  appointment: one(appointments, { fields: [patientLinks.appointmentId], references: [appointments.id] }),
}));
export const providerBlocksRelations = relations(providerBlocks, ({ one }) => ({
  clinic: one(clinics, { fields: [providerBlocks.clinicId], references: [clinics.id] }),
  provider: one(providers, { fields: [providerBlocks.providerId], references: [providers.id] }),
}));
export const waitlistRelations = relations(waitlist, ({ one }) => ({
  clinic: one(clinics, { fields: [waitlist.clinicId], references: [clinics.id] }),
  patient: one(patients, { fields: [waitlist.patientId], references: [patients.id] }),
  service: one(services, { fields: [waitlist.serviceId], references: [services.id] }),
}));
