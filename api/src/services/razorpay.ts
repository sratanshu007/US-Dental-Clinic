// Razorpay Subscriptions: the clinic owner opens a Razorpay subscription link, pays by card, and webhooks keep
// billingStatus in sync. Razorpay settles in INR; plans are created in USD in the Razorpay dashboard.
//   subscription.authenticated / activated / charged / resumed -> ACTIVE
//   subscription.pending / halted                              -> PAST_DUE (AI keeps answering; owner is warned)
//   subscription.cancelled / completed / expired              -> CANCELED (AI stops)
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { config } from "../config";
import { db, schema } from "../db";
import type { Clinic } from "../db/schema";
import { audit } from "../lib/audit";
import { HttpError } from "../lib/http";
import { notifyClinic } from "./notify";
import { PLANS, type Plan } from "./plans";

export const razorpayEnabled = () => !!(config.razorpay.keyId && config.razorpay.keySecret);

async function rzp<T>(method: string, path: string, body?: unknown): Promise<T> {
  const auth = Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString("base64");
  const r = await fetch(`${config.razorpay.apiBase}${path}`, {
    method, headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000),
  });
  const data = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) throw new HttpError(502, `Razorpay: ${data?.error?.description ?? `HTTP ${r.status}`}`);
  return data as T;
}

/** Create a subscription for the clinic's chosen plan and return the payment link to send the owner. */
export async function createSubscriptionLink(clinic: Clinic, plan: Plan, email?: string): Promise<{ url: string; subscriptionId: string }> {
  if (!razorpayEnabled()) throw new HttpError(503, "Razorpay is not configured on this server.");
  const planId = config.razorpay.plans[plan];
  if (!planId) throw new HttpError(503, `Set RAZORPAY_PLAN_${plan} (the Razorpay plan ID for ${PLANS[plan].name}).`);
  const sub = await rzp<{ id: string; short_url: string; status: string }>("POST", "/subscriptions", {
    plan_id: planId,
    total_count: 120, // monthly for up to 10 years; cancel any time
    quantity: 1,
    customer_notify: 1,
    notes: { clinicId: clinic.id, plan },
    ...(email ? { notify_info: { notify_email: email } } : {}),
  });
  await db.update(schema.clinics).set({ razorpaySubscriptionId: sub.id, plan, ...(email ? { billingEmail: email } : {}) }).where(eq(schema.clinics.id, clinic.id));
  return { url: sub.short_url, subscriptionId: sub.id };
}

/** Razorpay signs the raw webhook body with HMAC-SHA256 (hex) using the webhook secret. */
export function verifyWebhook(rawBody: Buffer, signature: string | undefined): boolean {
  if (!config.razorpay.webhookSecret || !signature) return false;
  const expected = crypto.createHmac("sha256", config.razorpay.webhookSecret).update(rawBody).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const STATUS: Record<string, "ACTIVE" | "PAST_DUE" | "CANCELED"> = {
  "subscription.authenticated": "ACTIVE", "subscription.activated": "ACTIVE", "subscription.charged": "ACTIVE",
  "subscription.resumed": "ACTIVE", "subscription.pending": "PAST_DUE", "subscription.halted": "PAST_DUE",
  "subscription.cancelled": "CANCELED", "subscription.completed": "CANCELED", "subscription.expired": "CANCELED",
};

export async function handleRazorpayEvent(event: { event: string; payload?: any }): Promise<void> {
  const status = STATUS[event.event];
  const sub = event.payload?.subscription?.entity;
  if (!status || !sub?.id) return; // other events (payment.*, invoice.*) need nothing
  let clinic = await db.query.clinics.findFirst({ where: eq(schema.clinics.razorpaySubscriptionId, sub.id) });
  if (!clinic && sub.notes?.clinicId) clinic = await db.query.clinics.findFirst({ where: eq(schema.clinics.id, String(sub.notes.clinicId)) });
  if (!clinic) return;
  const plan = sub.notes?.plan && PLANS[sub.notes.plan as Plan] ? (sub.notes.plan as Plan) : undefined;
  await db.update(schema.clinics).set({ billingStatus: status, razorpaySubscriptionId: sub.id, ...(plan ? { plan } : {}) }).where(eq(schema.clinics.id, clinic.id));
  await audit(null, { action: "BILLING_STATUS", clinicId: clinic.id, meta: { provider: "razorpay", event: event.event, status } }, "razorpay");
  if (status === "PAST_DUE") await notifyClinic(clinic.id, "BILLING", "Payment problem", "Your last payment didn't go through. Update your card from the Razorpay email to keep the AI receptionist running.", "/settings?tab=plan");
  if (status === "CANCELED") await notifyClinic(clinic.id, "BILLING", "Subscription ended", "Your subscription has ended, so the AI receptionist has stopped answering. Contact us to restart.", "/settings?tab=plan");
}
