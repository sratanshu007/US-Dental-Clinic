// Owner-only: billing (plan, usage, Stripe checkout/portal) and practice software (Open Dental & NexHealth) settings.
import { Router } from "express";
import { z } from "zod";
import { db, schema } from "../db";
import { eq } from "drizzle-orm";
import { audit } from "../lib/audit";
import { encrypt } from "../lib/crypto";
import { ah, badRequest } from "../lib/http";
import { clinicScope, requireAuth, requireRole } from "../middleware/auth";
import { config } from "../config";
import { createCheckout, createPortal, usageSummary } from "../services/billing";
import { createSubscriptionLink, razorpayEnabled } from "../services/razorpay";
import { planOf, PLANS } from "../services/plans";
import { pullBusy, pushAppointment, testConnection } from "../services/pms";
import {
  fetchMasterData,
  getConfiguredWebhookEndpointId,
  isNexhealthConfigured,
  listInstitutions,
  monthlyNexhealthUsage,
  registerWebhookEndpoint,
  subscribeClinicWebhook,
  testNexhealthConnection,
} from "../services/nexhealth";
import { getClinic } from "../services/scheduling";

export const integrationsRouter = Router();
integrationsRouter.use(requireAuth, requireRole("CLINIC_OWNER", "SUPER_ADMIN"));

// ---------------- Billing ----------------

integrationsRouter.get("/billing", ah(async (req, res) => {
  const clinic = await getClinic(clinicScope(req));
  const history = await db.query.usagePeriods.findMany({ where: eq(schema.usagePeriods.clinicId, clinic.id) });
  res.json({
    usage: await usageSummary(clinic),
    plans: PLANS,
    current: { plan: clinic.plan, ...planOf(clinic), billingStatus: clinic.billingStatus, hasCard: !!(clinic.stripeSubscriptionId || clinic.razorpaySubscriptionId),
      billingProvider: clinic.stripeSubscriptionId ? "stripe" : clinic.razorpaySubscriptionId ? "razorpay" : null },
    providers: { stripe: !!config.stripe.secretKey, razorpay: razorpayEnabled() },
    history: history.sort((a, b) => b.period.localeCompare(a.period)).slice(0, 12),
  });
}));

integrationsRouter.post("/billing/checkout", ah(async (req, res) => {
  const clinic = await getClinic(clinicScope(req));
  const b = z.object({
    plan: z.enum(["STARTER", "GROWTH", "PRO"]),
    setup: z.enum(["STANDARD", "PREMIUM", "NONE"]).default("STANDARD"),
    email: z.string().email().optional(),
  }).parse(req.body);
  // Founding / waived setup is decided by Deific (super admin), not by the clinic
  if (b.setup === "NONE" && req.user!.role !== "SUPER_ADMIN") b.setup = "STANDARD";
  res.json(await createCheckout(clinic, b));
}));

/** Razorpay subscription link for the chosen plan (owner pays by card; webhooks keep the status in sync). */
integrationsRouter.post("/billing/razorpay", ah(async (req, res) => {
  const clinic = await getClinic(clinicScope(req));
  const b = z.object({ plan: z.enum(["STARTER", "GROWTH", "PRO"]), email: z.string().email().optional() }).parse(req.body);
  const out = await createSubscriptionLink(clinic, b.plan, b.email);
  await audit(req, { action: "BILLING_LINK", clinicId: clinic.id, meta: { provider: "razorpay", plan: b.plan } });
  res.json(out);
}));

integrationsRouter.post("/billing/portal", ah(async (req, res) => {
  res.json(await createPortal(await getClinic(clinicScope(req))));
}));

// ---------------- Practice management software ----------------

integrationsRouter.get("/pms", ah(async (req, res) => {
  const c = await getClinic(clinicScope(req));
  const [usage, webhookEndpointId] = await Promise.all([
    c.pmsType === "NEXHEALTH" ? monthlyNexhealthUsage(c.id, c.timezone) : Promise.resolve(null),
    getConfiguredWebhookEndpointId(),
  ]);
  res.json({
    type: c.pmsType,
    connected: c.pmsType === "NEXHEALTH" ? !!(c.pmsSubdomain && c.pmsLocationId) : !!c.pmsCustomerKeyEnc,
    clinicNum: c.pmsClinicNum,
    operatoryNum: c.pmsOperatoryNum,
    providerMap: c.pmsProviderMap,
    subdomain: c.pmsSubdomain,
    locationId: c.pmsLocationId,
    operatoryId: c.pmsOperatoryId,
    syncEnabled: c.pmsSyncEnabled,
    serviceMap: c.pmsServiceMap,
    webhookSubscribedAt: c.pmsWebhookSubscribedAt,
    webhookEndpointConfigured: !!webhookEndpointId,
    masterCache: c.pmsMasterCacheJson,
    nexhealthConfigured: isNexhealthConfigured(),
    usage,
    lastSyncAt: c.pmsLastSyncAt,
    error: c.pmsSyncError,
    allowed: planOf(c).pmsSync,
  });
}));

integrationsRouter.put("/pms", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const c = await getClinic(clinicId);
  const b = z.object({
    type: z.enum(["NONE", "OPEN_DENTAL", "NEXHEALTH"]),
    customerKey: z.string().min(8).max(200).optional(),
    clinicNum: z.number().int().positive().nullable().optional(),
    operatoryNum: z.number().int().positive().nullable().optional(),
    providerMap: z.record(z.string(), z.union([z.number().int().positive(), z.string().min(1)])).optional(),
    subdomain: z.string().trim().max(120).nullable().optional(),
    locationId: z.string().trim().max(80).nullable().optional(),
    operatoryId: z.string().trim().max(80).nullable().optional(),
    syncEnabled: z.boolean().optional(),
    serviceMap: z.record(z.string(), z.string().min(1)).optional(),
  }).parse(req.body);
  if (b.type !== "NONE" && !planOf(c).pmsSync) throw badRequest("Practice software sync is included in the Growth and Pro plans.");
  const [updated] = await db.update(schema.clinics).set({
    pmsType: b.type,
    ...(b.customerKey ? { pmsCustomerKeyEnc: encrypt(b.customerKey) } : {}),
    ...(b.type === "NONE" ? { pmsCustomerKeyEnc: null, pmsSyncError: null, pmsSyncEnabled: false } : {}),
    ...(b.clinicNum !== undefined ? { pmsClinicNum: b.clinicNum } : {}),
    ...(b.operatoryNum !== undefined ? { pmsOperatoryNum: b.operatoryNum } : {}),
    ...(b.providerMap ? { pmsProviderMap: b.providerMap } : {}),
    ...(b.subdomain !== undefined ? { pmsSubdomain: b.subdomain || null } : {}),
    ...(b.locationId !== undefined ? { pmsLocationId: b.locationId || null } : {}),
    ...(b.operatoryId !== undefined ? { pmsOperatoryId: b.operatoryId || null } : {}),
    ...(b.syncEnabled !== undefined ? { pmsSyncEnabled: b.syncEnabled } : {}),
    ...(b.serviceMap ? { pmsServiceMap: b.serviceMap } : {}),
  }).where(eq(schema.clinics.id, clinicId)).returning();
  if (b.type === "NONE") await db.delete(schema.pmsBusyBlocks).where(eq(schema.pmsBusyBlocks.clinicId, clinicId));
  await audit(req, { action: "UPDATE_PMS", clinicId, meta: { type: b.type, keyChanged: !!b.customerKey, syncEnabled: updated.pmsSyncEnabled } });
  res.json({
    ok: true,
    type: updated.pmsType,
    connected: updated.pmsType === "NEXHEALTH" ? !!(updated.pmsSubdomain && updated.pmsLocationId) : !!updated.pmsCustomerKeyEnc,
  });
}));

/** Checks the key/credentials and lists PMS providers, operatories (+ NexHealth appointment types) for mapping. */
integrationsRouter.post("/pms/test", ah(async (req, res) => {
  const c = await getClinic(clinicScope(req));
  try {
    if (c.pmsType === "NEXHEALTH") {
      res.json({ ok: true, mode: "NEXHEALTH", ...(await testNexhealthConnection(c)) });
    } else {
      res.json({ ok: true, mode: "OPEN_DENTAL", ...(await testConnection(c)) });
    }
  } catch (e) {
    res.json({ ok: false, error: (e as Error).message });
  }
}));

integrationsRouter.post("/pms/sync", ah(async (req, res) => {
  const c = await getClinic(clinicScope(req));
  try {
    if (c.pmsType === "NEXHEALTH") {
      if (!c.pmsSubdomain || !c.pmsLocationId) throw badRequest("Enter NexHealth Subdomain and Location ID first.");
      const master = await fetchMasterData(c.id, c.pmsSubdomain, c.pmsLocationId);
      const webhook = await subscribeClinicWebhook(c).catch((e) => ({ subscribed: false, reason: (e as Error).message }));
      res.json({ ok: true, mode: "NEXHEALTH", master, webhook });
    } else {
      const busy = await pullBusy(c);
      await db.update(schema.clinics).set({ pmsLastSyncAt: new Date(), pmsSyncError: null }).where(eq(schema.clinics.id, c.id));
      res.json({ ok: true, mode: "OPEN_DENTAL", busyAppointments: busy });
    }
  } catch (e) {
    res.json({ ok: false, error: (e as Error).message });
  }
}));

/** Lists available NexHealth Institutions & Locations from the developer portal (super admin only to prevent cross-clinic tenant enumeration). */
integrationsRouter.get("/pms/nexhealth/institutions", requireRole("SUPER_ADMIN"), ah(async (_req, res) => {
  try {
    res.json({ ok: true, institutions: await listInstitutions() });
  } catch (e) {
    res.json({ ok: false, error: (e as Error).message, institutions: [] });
  }
}));

/** Register our /webhooks/nexhealth endpoint in NexHealth (super admin helper). */
integrationsRouter.post("/pms/nexhealth/webhook-register", requireRole("SUPER_ADMIN"), ah(async (req, res) => {
  const targetUrl = `${config.publicApiUrl.replace(/\/$/, "")}/webhooks/nexhealth`;
  const r = await registerWebhookEndpoint(targetUrl);
  await audit(req, { action: "REGISTER_NEXHEALTH_WEBHOOK", clinicId: clinicScope(req), meta: { endpointId: r.id } });
  res.json({ ok: true, targetUrl, endpointId: r.id, secretKey: r.secretKey });
}));

/** Subscribe this clinic's subdomain to our NexHealth webhook endpoint. */
integrationsRouter.post("/pms/nexhealth/subscribe", ah(async (req, res) => {
  const c = await getClinic(clinicScope(req));
  try {
    const r = await subscribeClinicWebhook(c);
    res.json({ ok: r.subscribed, ...r });
  } catch (e) {
    res.json({ ok: false, error: (e as Error).message });
  }
}));

/** Retry one appointment that failed to sync. */
integrationsRouter.post("/pms/push/:appointmentId", ah(async (req, res) => {
  const c = await getClinic(clinicScope(req));
  const a = await db.query.appointments.findFirst({ where: eq(schema.appointments.id, req.params.appointmentId) });
  if (!a || a.clinicId !== c.id) throw badRequest("Unknown appointment");
  try {
    await pushAppointment(c.id, a.id, a.rescheduledFromId ?? undefined);
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: (e as Error).message });
  }
}));
