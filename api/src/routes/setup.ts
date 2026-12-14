// Setup wizard: one place where a new clinic owner goes from "account created" to "AI answering calls".
// Most steps are computed from real data (so they can't be ticked without doing the work); a few manual steps
// (forwarding, test call) are ticked by the owner. 10DLC details are collected here for us to register the brand.
import { Router } from "express";
import { and, count, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db";
import { audit } from "../lib/audit";
import { decrypt, encrypt } from "../lib/crypto";
import { ah, HttpError } from "../lib/http";
import { normalizeUsPhone } from "../lib/phone";
import { clinicScope, requireAuth, requireRole } from "../middleware/auth";
import { getClinic } from "../services/scheduling";
import { features, planOf } from "../services/plans";
import { alert } from "../lib/alerts";

export const setupRouter = Router();
setupRouter.use(requireAuth);
const ownerOnly = requireRole("CLINIC_OWNER", "SUPER_ADMIN");

export const SETUP_STEPS = [
  { key: "details", title: "Clinic details", manual: false },
  { key: "hours", title: "Opening hours", manual: false },
  { key: "team", title: "Dentists & services", manual: false },
  { key: "knowledge", title: "What the AI should know", manual: false },
  { key: "followups", title: "Follow-ups & recall", manual: true },
  { key: "patients", title: "Import patients (optional)", manual: true },
  { key: "forwarding", title: "Forward your phone line", manual: true },
  { key: "testCall", title: "Make a test call", manual: true },
  { key: "tenDlc", title: "Texting registration (10DLC)", manual: false },
  { key: "billing", title: "Plan & billing", manual: false },
] as const;
type StepKey = (typeof SETUP_STEPS)[number]["key"];
const STEP_KEYS = SETUP_STEPS.map((s) => s.key) as [StepKey, ...StepKey[]];
const REQUIRED: StepKey[] = ["details", "hours", "team", "forwarding", "testCall", "billing"];

export async function setupStatus(clinicId: string) {
  const clinic = await getClinic(clinicId);
  const [[{ p }], [{ s }], [{ c }]] = await Promise.all([
    db.select({ p: count() }).from(schema.providers).where(and(eq(schema.providers.clinicId, clinicId), eq(schema.providers.active, true))),
    db.select({ s: count() }).from(schema.services).where(and(eq(schema.services.clinicId, clinicId), eq(schema.services.active, true))),
    db.select({ c: count() }).from(schema.calls).where(eq(schema.calls.clinicId, clinicId)),
  ]);
  const manual = clinic.setupProgress ?? {};
  const openDays = Object.values(clinic.businessHours ?? {}).filter((d) => d.length > 0).length;
  const computed: Partial<Record<StepKey, boolean>> = {
    details: !!(clinic.name && clinic.address && clinic.transferNumber),
    hours: openDays > 0,
    team: p > 0 && s > 0,
    knowledge: !!(clinic.insuranceAccepted || clinic.aiExtraInstructions || clinic.clinicRules),
    testCall: c > 0 || !!manual.testCall,
    tenDlc: !!clinic.tenDlcInfo?.legalName,
    billing: clinic.billingStatus === "ACTIVE" || !!clinic.stripeSubscriptionId || !!clinic.razorpaySubscriptionId,
  };
  const steps = SETUP_STEPS.map((s) => ({ ...s, done: !!(computed[s.key] ?? manual[s.key]), required: REQUIRED.includes(s.key) }));
  const plan = planOf(clinic);
  return {
    steps,
    doneCount: steps.filter((s) => s.done).length,
    canComplete: steps.filter((s) => s.required).every((s) => s.done),
    completedAt: clinic.setupCompletedAt,
    aiPhoneNumber: clinic.aiPhoneNumber,
    plan: { code: clinic.plan, name: plan.name, priceCents: plan.priceCents, minutes: plan.minutes, features: features(clinic) },
    tenDlc: clinic.tenDlcInfo
      ? { ...clinic.tenDlcInfo, ein: clinic.tenDlcInfo.einEnc ? decrypt(clinic.tenDlcInfo.einEnc) : clinic.tenDlcInfo.ein, einEnc: undefined }
      : null,
  };
}

setupRouter.get("/", ah(async (req, res) => res.json(await setupStatus(clinicScope(req)))));

setupRouter.patch("/", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({ step: z.enum(STEP_KEYS), done: z.boolean() }).parse(req.body);
  const clinic = await getClinic(clinicId);
  await db.update(schema.clinics).set({ setupProgress: { ...(clinic.setupProgress ?? {}), [b.step]: b.done } }).where(eq(schema.clinics.id, clinicId));
  res.json(await setupStatus(clinicId));
}));

const tenDlcSchema = z.object({
  legalName: z.string().trim().min(2).max(200),
  ein: z.string().trim().regex(/^\d{2}-?\d{7}$/, "EIN looks like 12-3456789"),
  address: z.string().trim().min(5).max(300),
  website: z.string().trim().url().max(300),
  contactName: z.string().trim().min(2).max(120),
  contactEmail: z.string().trim().email(),
  contactPhone: z.string().trim(),
});

setupRouter.post("/10dlc", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = tenDlcSchema.parse(req.body);
  const phone = normalizeUsPhone(b.contactPhone);
  if (!phone) throw new HttpError(400, "Enter a valid US phone number for the contact.");
  const { ein, ...rest } = b;
  const normalizedEin = ein.replace(/^(\d{2})-?(\d{7})$/, "$1-$2");
  const info = { ...rest, einEnc: encrypt(normalizedEin) ?? "", contactPhone: phone, submittedAt: new Date().toISOString() };
  await db.update(schema.clinics).set({ tenDlcInfo: info }).where(eq(schema.clinics.id, clinicId));
  await audit(req, { action: "SUBMIT_10DLC", clinicId }); // no EIN in the audit meta
  const clinic = await getClinic(clinicId);
  await alert("10dlc", `10DLC details submitted: ${clinic.name} sent their texting-registration details. Register the brand + campaign in Plivo.`).catch(() => {});
  res.json(await setupStatus(clinicId));
}));

setupRouter.post("/complete", ownerOnly, ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const status = await setupStatus(clinicId);
  if (!status.canComplete) {
    const missing = status.steps.filter((s) => s.required && !s.done).map((s) => s.title);
    throw new HttpError(400, `Finish these first: ${missing.join(", ")}.`, { missing });
  }
  await db.update(schema.clinics).set({ setupCompletedAt: new Date() }).where(eq(schema.clinics.id, clinicId));
  await audit(req, { action: "SETUP_COMPLETE", clinicId });
  res.json(await setupStatus(clinicId));
}));
