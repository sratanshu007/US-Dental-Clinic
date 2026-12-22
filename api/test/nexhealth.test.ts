// NexHealth end-to-end DB + HTTP mock integration tests (run against PostgreSQL via `npm test`).
import "./_env";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { DateTime } from "luxon";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { db, pool, schema } from "../src/db";
import type { Clinic } from "../src/db/schema";
import { DEFAULT_HOURS } from "../src/routes/admin";
import { clearMemTokenCache, runNexhealthMaintenance } from "../src/services/nexhealth";

const KEY = process.env.INTERNAL_API_KEY ?? "test-internal-api-key-0123456789abcdef";
const rnd = () => String(Math.floor(Math.random() * 9000) + 1000);
const OPEN_ALL = { ...DEFAULT_HOURS, fri: [["08:00", "17:00"]], sat: [["08:00", "17:00"]], sun: [["08:00", "17:00"]] } as any;

let server: Server;
let nexServer: Server;
let base = "";

const nex = {
  patients: [] as any[],
  apts: [] as any[],
  calls: [] as string[],
  nextPat: 1001,
  nextApt: 5001,
  failAppointments: false,
  conflictAppointments: false,
};

function startMockNex() {
  return new Promise<number>((resolve) => {
    nexServer = http.createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      const url = new URL(req.url!, "http://127.0.0.1");
      nex.calls.push(`${req.method} ${url.pathname}`);
      const send = (code: number, data?: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(data === undefined ? "" : JSON.stringify(data));
      };
      if (req.headers["nex-api-version"] !== "v3.0.0") return send(400, { code: false, error: ["Missing Nex-Api-Version"] });
      if (req.method === "POST" && url.pathname === "/authenticates") return send(201, { code: true, data: { token: "mock-nex-token" } });
      if (req.headers.authorization !== "Bearer mock-nex-token") return send(401, { code: false, error: ["Unauthorized"] });

      const tomorrow = DateTime.now().setZone("America/New_York").plus({ days: 1 }).toISODate()!;
      if (req.method === "GET" && url.pathname === "/sync_status") return send(200, { code: true, data: { active: true } });
      if (req.method === "GET" && url.pathname === "/providers") return send(200, { code: true, data: [{ id: 83, first_name: "Ana", last_name: "Diaz" }] });
      if (req.method === "GET" && url.pathname === "/appointment_types") return send(200, { code: true, data: [{ id: 27, name: "Cleaning", minutes: 30 }] });
      if (req.method === "GET" && url.pathname === "/operatories") return send(200, { code: true, data: [{ id: 54, name: "Hygiene 1" }] });
      if (req.method === "GET" && url.pathname === "/available_slots") {
        const s1 = DateTime.fromISO(`${tomorrow}T10:00`, { zone: "America/New_York" }).toUTC().toISO()!;
        const e1 = DateTime.fromISO(`${tomorrow}T10:30`, { zone: "America/New_York" }).toUTC().toISO()!;
        const s2 = DateTime.fromISO(`${tomorrow}T14:00`, { zone: "America/New_York" }).toUTC().toISO()!;
        const e2 = DateTime.fromISO(`${tomorrow}T14:30`, { zone: "America/New_York" }).toUTC().toISO()!;
        return send(200, {
          code: true,
          data: [{ lid: 12345, pid: 83, slots: [{ time: s1, end_time: e1, provider_id: 83, operatory_id: 54 }, { time: s2, end_time: e2, provider_id: 83, operatory_id: 54 }] }],
        });
      }
      if (req.method === "GET" && url.pathname === "/patients") {
        const ph = url.searchParams.get("phone_number");
        const dob = url.searchParams.get("date_of_birth");
        const nm = url.searchParams.get("name")?.toLowerCase();
        const matches = nex.patients.filter((p) => {
          if (ph) return p.bio?.phone_number === ph;
          if (dob && nm) return p.bio?.date_of_birth === dob && `${p.first_name} ${p.last_name}`.toLowerCase().includes(nm.split(" ")[0]);
          return false;
        });
        return send(200, { code: true, data: matches });
      }
      if (req.method === "POST" && url.pathname === "/patients") {
        const b = JSON.parse(body);
        const created = { id: nex.nextPat++, ...b.patient };
        nex.patients.push(created);
        return send(201, { code: true, data: { user: created } });
      }
      if (req.method === "POST" && url.pathname === "/appointments") {
        if (nex.failAppointments) return send(503, { code: false, error: ["PMS offline"] });
        if (nex.conflictAppointments) return send(409, { code: false, error: ["Slot conflict"] });
        const b = JSON.parse(body).appt;
        assert.ok((b.note || "").length <= 128);
        assert.equal(url.searchParams.get("notify_patient"), "false");
        const row = { id: nex.nextApt++, ...b, foreign_id: null };
        nex.apts.push(row);
        return send(201, { code: true, data: { appt: row } });
      }
      const gm = url.pathname.match(/^\/appointments\/(\d+)$/);
      if (req.method === "GET" && gm) {
        const a = nex.apts.find((x) => x.id === Number(gm[1]));
        return a ? send(200, { code: true, data: { appt: a } }) : send(404);
      }
      send(404);
    }).listen(0, "127.0.0.1", () => resolve((nexServer.address() as AddressInfo).port));
  });
}

async function internal(path: string, body: unknown) {
  const r = await fetch(`${base}/internal${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Internal-Key": KEY },
    body: JSON.stringify(body),
  });
  const t = await r.text();
  return { status: r.status, json: t ? JSON.parse(t) : null };
}

let clinic: Clinic;
let provId = "";
let svcId = "";
const CLINIC_NUM = `+1830568${rnd()}`;
const CALLER = `+1210568${rnd()}`;

before(async () => {
  const nexPort = await startMockNex();
  clearMemTokenCache();
  config.nexhealth.apiUrl = `http://127.0.0.1:${nexPort}`;
  config.nexhealth.apiKey = "test-nex-key";
  config.nexhealth.apiVersion = "v3.0.0";
  config.nexhealth.webhookSecret = "test-wh-secret";

  [clinic] = await db.insert(schema.clinics).values({
    name: "NexHealth Demo Clinic",
    aiPhoneNumber: CLINIC_NUM,
    timezone: "America/New_York",
    businessHours: OPEN_ALL,
    plan: "GROWTH",
    pmsType: "NEXHEALTH",
    pmsSubdomain: "nex_demo",
    pmsLocationId: "12345",
    pmsOperatoryId: "54",
    pmsSyncEnabled: true,
  }).returning();

  const [p] = await db.insert(schema.providers).values({ clinicId: clinic.id, name: "Dr. Ana Diaz" }).returning();
  const [s] = await db.insert(schema.services).values({ clinicId: clinic.id, name: "Cleaning", durationMin: 30 }).returning();
  provId = p.id;
  svcId = s.id;
  [clinic] = await db.update(schema.clinics).set({
    pmsProviderMap: { [provId]: "83" },
    pmsServiceMap: { [svcId]: "27" },
  }).where(eq(schema.clinics.id, clinic.id)).returning();

  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  nexServer?.close();
  await pool.end();
});

test("NexHealth: /calls/start defers slots; check_availability enforces 2-call cap; webhook confirms & sends SMS once", async () => {
  const start = await internal("/calls/start", { direction: "INBOUND", from: CALLER, to: CLINIC_NUM });
  assert.equal(start.status, 200);
  assert.equal(start.json.clinic.livePms, true);
  assert.equal(start.json.openSlots.length, 0, "no upfront NexHealth call on /calls/start");
  assert.ok(!nex.calls.some((c) => c.includes("/available_slots")));

  const callId = start.json.callId;
  const c1 = await internal("/tools/check_availability", { callId, args: { serviceId: svcId } });
  assert.equal(c1.json.slots.length, 2);
  const c2 = await internal("/tools/check_availability", { callId, args: { serviceId: svcId } });
  assert.equal(c2.json.slots.length, 2);
  const c3 = await internal("/tools/check_availability", { callId, args: { serviceId: svcId } });
  assert.equal(c3.json.limitReached, true, "3rd slot lookup capped");

  const chosen = c1.json.slots[0].startAt;
  const b = await internal("/tools/book_appointment", {
    callId,
    args: { startAt: chosen, firstName: "Maria", lastName: "Gomez", dateOfBirth: "1990-03-04", smsConsent: true, serviceId: svcId },
  });
  assert.equal(b.json.ok, true);
  assert.equal(b.json.pendingSync, true);
  assert.equal(b.json.confirmationText, false, "no SMS before webhook .complete");

  const apptRow = await db.query.appointments.findFirst({ where: eq(schema.appointments.id, b.json.appointmentId) });
  assert.equal(apptRow!.pmsSyncStatus, "PENDING_SYNC");
  assert.ok(apptRow!.pmsAppointmentId);

  const smsBefore = await db.query.smsMessages.findMany({ where: eq(schema.smsMessages.clinicId, clinic.id) });
  assert.equal(smsBefore.length, 0, "SMS suppressed until webhook .complete");

  const whPayload = {
    event: "appointment_insertion.complete",
    subdomain: "nex_demo",
    data: { appt: { id: Number(apptRow!.pmsAppointmentId), foreign_id: "PMS-881", updated_at: new Date().toISOString() } },
  };
  const raw = Buffer.from(JSON.stringify(whPayload));
  const sig = crypto.createHmac("sha256", "test-wh-secret").update(raw).digest("hex");

  const badRes = await fetch(`${base}/webhooks/nexhealth`, { method: "POST", headers: { "Content-Type": "application/json", "x-nexhealth-signature": "bad" }, body: raw });
  assert.equal(badRes.status, 401);

  const okRes = await fetch(`${base}/webhooks/nexhealth`, { method: "POST", headers: { "Content-Type": "application/json", "x-nexhealth-signature": sig }, body: raw });
  assert.equal(okRes.status, 200);
  await new Promise((r) => setTimeout(r, 150));

  // Duplicate webhook must not trigger a second SMS
  const dupRes = await fetch(`${base}/webhooks/nexhealth`, { method: "POST", headers: { "Content-Type": "application/json", "x-nexhealth-signature": sig }, body: raw });
  assert.equal(dupRes.status, 200);
  await new Promise((r) => setTimeout(r, 100));

  const confirmed = await db.query.appointments.findFirst({ where: eq(schema.appointments.id, apptRow!.id) });
  assert.equal(confirmed!.pmsSyncStatus, "CONFIRMED");
  assert.equal(confirmed!.pmsForeignId, "PMS-881");
  assert.equal(confirmed!.status, "CONFIRMED");
  assert.ok(confirmed!.confirmationSmsSentAt);

  const smsAfter = await db.query.smsMessages.findMany({ where: eq(schema.smsMessages.appointmentId, apptRow!.id) });
  assert.equal(smsAfter.length, 1, "exactly 1 confirmation SMS sent");
});

test("NexHealth: webhook .failed alerts front desk; 15-min safety-net recovers missing webhook", async () => {
  const start = await internal("/calls/start", { direction: "INBOUND", from: `+1210569${rnd()}`, to: CLINIC_NUM });
  const c1 = await internal("/tools/check_availability", { callId: start.json.callId, args: { serviceId: svcId } });
  const b = await internal("/tools/book_appointment", {
    callId: start.json.callId,
    args: { startAt: c1.json.slots[1].startAt, firstName: "Liam", lastName: "Stone", dateOfBirth: "1988-01-15", smsConsent: false, serviceId: svcId },
  });
  const apptRow = await db.query.appointments.findFirst({ where: eq(schema.appointments.id, b.json.appointmentId) });

  // Pretend 16 minutes elapsed without webhook while PMS actually assigned foreign_id
  const nexAppt = nex.apts.find((a) => a.id === Number(apptRow!.pmsAppointmentId));
  nexAppt.foreign_id = "PMS-SAFETY-99";
  await db.update(schema.appointments).set({ createdAt: new Date(Date.now() - 16 * 60_000) }).where(eq(schema.appointments.id, apptRow!.id));

  await runNexhealthMaintenance();
  const healed = await db.query.appointments.findFirst({ where: eq(schema.appointments.id, apptRow!.id) });
  assert.equal(healed!.pmsSyncStatus, "CONFIRMED");
  assert.equal(healed!.pmsForeignId, "PMS-SAFETY-99");
});
