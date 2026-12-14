// v6: $499/$799/$1,099 plans with feature gating, recall calls, patient CSV import, Spanish flag,
// Razorpay subscriptions (mock Razorpay API), setup wizard.
import "./_env";
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { and, eq } from "drizzle-orm";

// Mock Razorpay API (must be configured before config loads)
const RZP_PORT = 47000 + Math.floor(Math.random() * 900);
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
process.env.RAZORPAY_WEBHOOK_SECRET = "rzp_whsec";
process.env.RAZORPAY_API_BASE = `http://127.0.0.1:${RZP_PORT}/v1`;
process.env.RAZORPAY_PLAN_STARTER = "plan_starter";
process.env.RAZORPAY_PLAN_GROWTH = "plan_growth";
process.env.RAZORPAY_PLAN_PRO = "plan_pro";
const rzpCalls: { auth?: string; body: any }[] = [];
const rzp = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (req.method === "POST" && req.url === "/v1/subscriptions") {
      rzpCalls.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ id: "sub_TEST123", status: "created", short_url: "https://rzp.io/i/test123" }));
    }
    res.writeHead(404); res.end("{}");
  });
});

let server: http.Server;
let base = "";
let token = "";
let clinicId = "";
const KEY = process.env.INTERNAL_API_KEY ?? "dev-internal-key";
const CLINIC_NUMBER = `+1830559${String(Math.floor(Math.random() * 9000) + 1000)}`;
const OWNER_EMAIL = `owner6-${Date.now()}@test.local`;
const OWNER_PASS = "Test-Owner-Password-6";
const uniq = () => String(Math.floor(Math.random() * 9000) + 1000);

let db: typeof import("../src/db")["db"];
let pool: typeof import("../src/db")["pool"];
let schema: typeof import("../src/db")["schema"];

async function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}, raw?: string) {
  const r = await fetch(base + p, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await r.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, json };
}
const setPlan = (plan: "STARTER" | "GROWTH" | "PRO") => db.update(schema.clinics).set({ plan }).where(eq(schema.clinics.id, clinicId));

before(async () => {
  await new Promise<void>((r) => rzp.listen(RZP_PORT, "127.0.0.1", r));
  ({ db, pool, schema } = await import("../src/db"));
  const { createApp } = await import("../src/app");
  const { DEFAULT_HOURS } = await import("../src/routes/admin");
  const [clinic] = await db.insert(schema.clinics).values({
    name: "V6 Dental", aiPhoneNumber: CLINIC_NUMBER, timezone: "America/Chicago", businessHours: DEFAULT_HOURS, plan: "STARTER",
  }).returning();
  clinicId = clinic.id;
  await db.insert(schema.users).values({
    clinicId, email: OWNER_EMAIL, name: "Owner", role: "CLINIC_OWNER", passwordHash: await bcrypt.hash(OWNER_PASS, 10),
  });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = (await call("POST", "/auth/login", { email: OWNER_EMAIL, password: OWNER_PASS })).json.accessToken;
  assert.ok(token);
});
after(async () => {
  server.close(); rzp.close();
  await pool.end();
});

test("pricing: $499 / $799 / $1,099 with growing minutes", async () => {
  const { PLANS, planFor } = await import("../src/services/plans");
  assert.deepEqual([PLANS.STARTER.priceCents, PLANS.GROWTH.priceCents, PLANS.PRO.priceCents], [49900, 79900, 109900]);
  assert.ok(PLANS.STARTER.minutes < PLANS.GROWTH.minutes && PLANS.GROWTH.minutes < PLANS.PRO.minutes);
  assert.equal(planFor("recall"), "Growth");
  assert.equal(planFor("spanish"), "Pro");
});

test("plan gating: Starter can't turn on recall, review links or Spanish; Growth gets recall but not Spanish", async () => {
  await setPlan("STARTER");
  let r = await call("PATCH", "/api/settings", { recallEnabled: true });
  assert.equal(r.status, 403); assert.equal(r.json.details.code, "PLAN_UPGRADE"); assert.match(r.json.error, /Growth/);
  r = await call("PATCH", "/api/settings", { googleReviewUrl: "https://g.page/r/x" });
  assert.equal(r.status, 403);
  r = await call("PATCH", "/api/settings", { spanishEnabled: true });
  assert.equal(r.status, 403); assert.match(r.json.error, /Pro/);
  r = await call("PATCH", "/api/settings", { recallEnabled: false, spanishEnabled: false });
  assert.equal(r.status, 200, "turning things off is always allowed");

  await setPlan("GROWTH");
  r = await call("PATCH", "/api/settings", { recallEnabled: true, recallMonths: 6, recallDailyLimit: 10 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", "/api/settings", { spanishEnabled: true });
  assert.equal(r.status, 403);

  await setPlan("PRO");
  r = await call("PATCH", "/api/settings", { spanishEnabled: true });
  assert.equal(r.status, 200);
  const start = await call("POST", "/internal/calls/start", { direction: "INBOUND", from: `+1210560${uniq()}`, to: CLINIC_NUMBER }, { "X-Internal-Key": KEY });
  assert.equal(start.json.clinic.spanish, true, "the voice agent is told to speak Spanish");

  await setPlan("GROWTH"); // downgrade: Spanish stays stored but is off for calls
  const start2 = await call("POST", "/internal/calls/start", { direction: "INBOUND", from: `+1210560${uniq()}`, to: CLINIC_NUMBER }, { "X-Internal-Key": KEY });
  assert.equal(start2.json.clinic.spanish, false);
});

test("patient CSV import: upsert, last visit, consent only when confirmed, bad rows skipped", async () => {
  const p1 = `+1210561${uniq()}`, p2 = `+1210562${uniq()}`;
  const csv = [
    "First Name,Last Name,Phone,Email,Last Visit,SMS OK,Call OK",
    `Ana,Lopez,${p1.slice(2)},ana@example.com,2025-01-15,yes,yes`,
    `"Smith, Jr",Bob,(210) ${p2.slice(5, 8)}-${p2.slice(8)},,03/02/2025,no,yes`,
    `Bad,Row,12345,,,,`,
  ].join("\n");
  let r = await call("POST", "/api/patients/import", { csv, consentConfirmed: false });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.created, 2); assert.equal(r.json.skipped, 1);
  let ana = await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, p1)) });
  assert.ok(ana?.lastVisitAt); assert.equal(ana!.callConsent, false, "no consent without the checkbox");

  r = await call("POST", "/api/patients/import", { csv, consentConfirmed: true });
  assert.equal(r.json.updated, 2);
  ana = await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, p1)) });
  assert.equal(ana!.callConsent, true); assert.equal(ana!.smsConsent, true);
  const bob = await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, p2)) });
  assert.equal(bob!.firstName, "Smith, Jr"); assert.equal(bob!.smsConsent, false);
});

test("recall job: creates RECALL tasks for due patients only, once, within the daily limit", async () => {
  await setPlan("GROWTH");
  const { recallJob } = await import("../src/jobs");
  const old = new Date(Date.now() - 400 * 86400_000), recent = new Date(Date.now() - 30 * 86400_000);
  const mk = (extra: Partial<typeof schema.patients.$inferInsert>) =>
    db.insert(schema.patients).values({ clinicId, phone: `+1210563${uniq()}`, firstName: "R", callConsent: true, ...extra }).returning().then((x) => x[0]);
  const due = await mk({ lastVisitAt: old });
  const notDue = await mk({ lastVisitAt: recent });
  const optedOut = await mk({ lastVisitAt: old, callOptOut: true });
  const noConsent = await mk({ lastVisitAt: old, callConsent: false });
  await db.update(schema.clinics).set({ recallEnabled: true, recallDailyLimit: 50 }).where(eq(schema.clinics.id, clinicId));

  await recallJob();
  const tasks = await db.query.outboundTasks.findMany({ where: and(eq(schema.outboundTasks.clinicId, clinicId), eq(schema.outboundTasks.purpose, "RECALL")) });
  const ids = tasks.map((t) => t.patientId);
  assert.ok(ids.includes(due.id));
  for (const p of [notDue, optedOut, noConsent]) assert.ok(!ids.includes(p.id));
  await recallJob();
  const again = await db.query.outboundTasks.findMany({ where: and(eq(schema.outboundTasks.patientId, due.id), eq(schema.outboundTasks.purpose, "RECALL")) });
  assert.equal(again.length, 1, "not contacted twice");

  // Starter clinic: job does nothing even if the flag is on in the DB
  await db.delete(schema.outboundTasks).where(eq(schema.outboundTasks.clinicId, clinicId));
  await db.update(schema.patients).set({ recallLastAt: null }).where(eq(schema.patients.clinicId, clinicId));
  await setPlan("STARTER");
  await recallJob();
  const none = await db.query.outboundTasks.findMany({ where: eq(schema.outboundTasks.clinicId, clinicId) });
  assert.equal(none.length, 0);
  await setPlan("GROWTH");
});

test("Razorpay: checkout link, signed webhook activates, bad signature rejected, halted -> past due", async () => {
  const r = await call("POST", "/api/integrations/billing/razorpay", { plan: "PRO" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.url, "https://rzp.io/i/test123");
  const sent = rzpCalls.at(-1)!;
  assert.equal(sent.body.plan_id, "plan_pro"); assert.equal(sent.body.notes.clinicId, clinicId);
  assert.equal(sent.auth, "Basic " + Buffer.from("rzp_test_key:rzp_test_secret").toString("base64"));

  const billing = await call("GET", "/api/integrations/billing");
  assert.equal(billing.json.providers.razorpay, true);

  const hook = async (event: string, sig?: string) => {
    const raw = JSON.stringify({ event, payload: { subscription: { entity: { id: "sub_TEST123", status: "active", notes: { clinicId, plan: "PRO" } } } } });
    const signature = sig ?? crypto.createHmac("sha256", "rzp_whsec").update(raw).digest("hex");
    return call("POST", "/webhooks/razorpay", undefined, { "X-Razorpay-Signature": signature }, raw);
  };
  assert.equal((await hook("subscription.activated", "deadbeef")).status, 400);
  assert.equal((await hook("subscription.activated")).status, 200);
  let c = await db.query.clinics.findFirst({ where: eq(schema.clinics.id, clinicId) });
  assert.equal(c!.billingStatus, "ACTIVE"); assert.equal(c!.plan, "PRO");
  await hook("subscription.halted");
  c = await db.query.clinics.findFirst({ where: eq(schema.clinics.id, clinicId) });
  assert.equal(c!.billingStatus, "PAST_DUE");
  await hook("subscription.cancelled");
  c = await db.query.clinics.findFirst({ where: eq(schema.clinics.id, clinicId) });
  assert.equal(c!.billingStatus, "CANCELED");
  await db.update(schema.clinics).set({ billingStatus: "TRIAL", razorpaySubscriptionId: null }).where(eq(schema.clinics.id, clinicId));
});

test("setup wizard: computed steps, manual ticks, 10DLC, can't finish early", async () => {
  let s = await call("GET", "/api/setup");
  assert.equal(s.status, 200);
  const step = (k: string) => s.json.steps.find((x: any) => x.key === k);
  assert.equal(step("hours").done, true, "default hours count");
  assert.equal(step("team").done, false);
  assert.equal((await call("POST", "/api/setup/complete")).status, 400);

  await db.insert(schema.providers).values({ clinicId, name: "Dr. Six" });
  await db.insert(schema.services).values({ clinicId, name: "Exam", durationMin: 30 });
  await call("PATCH", "/api/settings", { address: "1 Main St, San Antonio, TX", transferNumber: "(210) 555-0101" });
  await call("PATCH", "/api/setup", { step: "forwarding", done: true });
  await call("PATCH", "/api/setup", { step: "testCall", done: true });

  const bad = await call("POST", "/api/setup/10dlc", { legalName: "V6 Dental PLLC", ein: "123", address: "1 Main St", website: "https://v6.example", contactName: "Owner", contactEmail: "o@v6.example", contactPhone: "2105550102" });
  assert.equal(bad.status, 400, "EIN validated");
  s = await call("POST", "/api/setup/10dlc", { legalName: "V6 Dental PLLC", ein: "123456789", address: "1 Main St, San Antonio", website: "https://v6.example", contactName: "Owner", contactEmail: "o@v6.example", contactPhone: "2105550102" });
  assert.equal(s.status, 200, JSON.stringify(s.json));
  assert.equal(s.json.tenDlc.ein, "12-3456789");
  assert.equal(step("tenDlc").done, true);
  const settings = await call("GET", "/api/settings");
  assert.equal(settings.json.clinic.tenDlcInfo, undefined, "EIN not exposed in general settings");
  assert.equal(settings.json.clinic.tenDlcSubmitted, true);

  assert.equal((await call("POST", "/api/setup/complete")).status, 400, "billing still missing");
  await db.update(schema.clinics).set({ billingStatus: "ACTIVE" }).where(eq(schema.clinics.id, clinicId));
  s = await call("POST", "/api/setup/complete");
  assert.equal(s.status, 200, JSON.stringify(s.json));
  assert.ok(s.json.completedAt);
  const dash = await call("GET", "/api/dashboard");
  assert.ok(dash.json.clinic.setupCompletedAt);
});
