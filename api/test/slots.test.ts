import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import { and, eq, inArray } from "drizzle-orm";
import { DateTime } from "luxon";
import { createApp } from "../src/app";
import { db, pool, runAutoMigrations, schema } from "../src/db";
import { DEFAULT_HOURS } from "../src/routes/admin";

let server: Server;
let base = "";
let tokenA = "";
let tokenB = "";
let clinicAId = "";
let clinicBId = "";
let clinicANum = "";
let clinicBNum = "";

const KEY = process.env.INTERNAL_API_KEY ?? "dev-internal-key";
const rand4 = () => String(Math.floor(Math.random() * 9000) + 1000);

async function reqJson(method: string, path: string, body?: unknown, tok?: string, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* plain */ }
  return { status: r.status, json };
}

const apiA = (method: string, path: string, body?: unknown) => reqJson(method, path, body, tokenA);
const apiB = (method: string, path: string, body?: unknown) => reqJson(method, path, body, tokenB);
const internal = (path: string, body: unknown) => reqJson("POST", `/internal${path}`, body, undefined, { "X-Internal-Key": KEY });

let targetDate = "";
let secondDate = "";
let tz = "America/Chicago";

before(async () => {
  await runAutoMigrations();

  clinicANum = `+1830555${rand4()}`;
  clinicBNum = `+1830556${rand4()}`;
  const emailA = `slots-a-${Date.now()}@test.local`;
  const emailB = `slots-b-${Date.now()}@test.local`;
  const pass = "Test-Slots-Pass-1";

  const [cA] = await db.insert(schema.clinics).values({
    name: "Slots Dental A",
    aiPhoneNumber: clinicANum,
    timezone: tz,
    businessHours: { ...DEFAULT_HOURS, sat: [["08:00", "17:00"]], sun: [["08:00", "17:00"]] },
  }).returning();
  const [cB] = await db.insert(schema.clinics).values({
    name: "Slots Dental B",
    aiPhoneNumber: clinicBNum,
    timezone: tz,
    businessHours: { ...DEFAULT_HOURS, sat: [["08:00", "17:00"]], sun: [["08:00", "17:00"]] },
  }).returning();
  clinicAId = cA.id;
  clinicBId = cB.id;

  const hash = await bcrypt.hash(pass, 8);
  await db.insert(schema.users).values([
    { clinicId: clinicAId, email: emailA, name: "Owner A", role: "CLINIC_OWNER", passwordHash: hash },
    { clinicId: clinicBId, email: emailB, name: "Owner B", role: "CLINIC_OWNER", passwordHash: hash },
  ]);

  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const rA = await reqJson("POST", "/auth/login", { email: emailA, password: pass });
  const rB = await reqJson("POST", "/auth/login", { email: emailB, password: pass });
  assert.equal(rA.status, 200);
  assert.equal(rB.status, 200);
  tokenA = rA.json.accessToken;
  tokenB = rB.json.accessToken;

  const now = DateTime.now().setZone(tz);
  targetDate = now.plus({ days: 1 }).toISODate()!;
  secondDate = now.plus({ days: 2 }).toISODate()!;
});

after(async () => {
  try {
    const ids = [clinicAId, clinicBId].filter(Boolean);
    if (ids.length) {
      await db.delete(schema.auditLogs).where(inArray(schema.auditLogs.clinicId, ids));
      await db.delete(schema.notifications).where(inArray(schema.notifications.clinicId, ids));
      await db.delete(schema.patientLinks).where(inArray(schema.patientLinks.clinicId, ids));
      await db.delete(schema.smsMessages).where(inArray(schema.smsMessages.clinicId, ids));
      await db.delete(schema.outboundTasks).where(inArray(schema.outboundTasks.clinicId, ids));
      await db.delete(schema.crmActivities).where(inArray(schema.crmActivities.clinicId, ids));
      await db.delete(schema.crmTasks).where(inArray(schema.crmTasks.clinicId, ids));
      await db.delete(schema.leads).where(inArray(schema.leads.clinicId, ids));
      await db.delete(schema.calls).where(inArray(schema.calls.clinicId, ids));
      await db.delete(schema.appointments).where(inArray(schema.appointments.clinicId, ids));
      await db.delete(schema.slots).where(inArray(schema.slots.clinicId, ids));
      await db.delete(schema.patients).where(inArray(schema.patients.clinicId, ids));
      const userRows = await db.query.users.findMany({ where: inArray(schema.users.clinicId, ids), columns: { id: true } });
      if (userRows.length) {
        await db.delete(schema.sessions).where(inArray(schema.sessions.userId, userRows.map((u) => u.id)));
      }
      await db.delete(schema.users).where(inArray(schema.users.clinicId, ids));
      await db.delete(schema.clinics).where(inArray(schema.clinics.id, ids));
    }
  } finally {
    server.close();
    await pool.end();
  }
});

let cap3SlotId = "";
let concurrentSlotId = "";
let altSlot1Id = "";
let altSlot2Id = "";
let deleteSlotId = "";

test("manual slot creation validates duplicates, past times, and date window", async () => {
  // Past date blocked
  const pastDay = DateTime.now().setZone(tz).minus({ days: 1 }).toISODate()!;
  const pastRes = await apiA("POST", "/api/slots", { date: pastDay, time: "10:00", capacity: 2 });
  assert.equal(pastRes.status, 400);

  // Far date outside default 7-day window blocked
  const farDay = DateTime.now().setZone(tz).plus({ days: 10 }).toISODate()!;
  const farRes = await apiA("POST", "/api/slots", { date: farDay, time: "10:00", capacity: 2 });
  assert.equal(farRes.status, 400);

  // Valid slot with capacity 3
  const ok1 = await apiA("POST", "/api/slots", { date: targetDate, time: "10:00", capacity: 3 });
  assert.equal(ok1.status, 201, JSON.stringify(ok1.json));
  assert.equal(ok1.json.capacity, 3);
  assert.equal(ok1.json.booked, 0);
  assert.equal(ok1.json.left, 3);
  cap3SlotId = ok1.json.id;

  // Duplicate date + time blocked
  const dup = await apiA("POST", "/api/slots", { date: targetDate, time: "10:00", capacity: 1 });
  assert.equal(dup.status, 409);

  // Add additional slots for concurrency & alternative tests
  const s2 = await apiA("POST", "/api/slots", { date: targetDate, time: "11:00", capacity: 2 });
  const s3 = await apiA("POST", "/api/slots", { date: targetDate, time: "13:00", capacity: 2 });
  const s4 = await apiA("POST", "/api/slots", { date: secondDate, time: "09:30", capacity: 2 });
  const s5 = await apiA("POST", "/api/slots", { date: secondDate, time: "14:00", capacity: 2 });
  assert.equal(s2.status, 201);
  assert.equal(s3.status, 201);
  assert.equal(s4.status, 201);
  assert.equal(s5.status, 201);
  concurrentSlotId = s2.json.id;
  altSlot1Id = s3.json.id;
  altSlot2Id = s4.json.id;
  deleteSlotId = s5.json.id;
});

test("get_available_slots excludes past, closed, and full slots; closing updates AI options immediately", async () => {
  // Insert one past slot & one closed future slot directly
  const yesterday = DateTime.now().setZone(tz).minus({ days: 1 }).toISODate()!;
  await db.insert(schema.slots).values([
    { clinicId: clinicAId, slotDate: yesterday, startTime: "09:00:00", capacity: 2, isOpen: true },
    { clinicId: clinicAId, slotDate: targetDate, startTime: "15:00:00", capacity: 2, isOpen: false },
  ]);

  const startCall = await internal("/calls/start", { direction: "INBOUND", from: `+1210555${rand4()}`, to: clinicANum });
  assert.equal(startCall.status, 200);
  assert.equal(startCall.json.upcomingSlots, undefined, "no hardcoded/preloaded upcomingSlots in /calls/start");
  const callId = startCall.json.callId;

  const avail = await internal("/tools/get_available_slots", { callId, args: { date: targetDate } });
  assert.equal(avail.status, 200, JSON.stringify(avail.json));
  assert.equal(avail.json.ok, true);
  assert.deepEqual(
    avail.json.slots.map((s: any) => s.time),
    ["10:00", "11:00", "13:00"],
    "only future open slots with left > 0 on targetDate, sorted by time",
  );
  assert.equal(avail.json.slots[0].slot_id, cap3SlotId);
  assert.equal(avail.json.slots[0].left, 3);

  // Close the 10:00 slot -> immediately removed from get_available_slots
  const closeRes = await apiA("PATCH", `/api/slots/${cap3SlotId}`, { isOpen: false });
  assert.equal(closeRes.status, 200);
  assert.equal(closeRes.json.left, 0);
  assert.equal(closeRes.json.status, "closed");

  const availAfterClose = await internal("/tools/get_available_slots", { callId, args: { date: targetDate } });
  assert.deepEqual(availAfterClose.json.slots.map((s: any) => s.time), ["11:00", "13:00"]);

  // Reopen 10:00 slot -> restored immediately
  const reopenRes = await apiA("PATCH", `/api/slots/${cap3SlotId}`, { isOpen: true });
  assert.equal(reopenRes.status, 200);
  assert.equal(reopenRes.json.left, 3);
  assert.equal(reopenRes.json.status, "available");
});

test("booking 3 times fills capacity=3 slot, hides it from AI, and shows booked callers in dashboard", async () => {
  for (let i = 1; i <= 3; i++) {
    const start = await internal("/calls/start", { direction: "INBOUND", from: `+1210551${rand4()}`, to: clinicANum });
    const res = await internal("/tools/book_slot", {
      callId: start.json.callId,
      args: { slot_id: cap3SlotId, patient_name: `Caller ${i}`, reason: "Cleaning" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true, JSON.stringify(res.json));
  }

  // Capacity cannot drop below booked=3
  const lower = await apiA("PATCH", `/api/slots/${cap3SlotId}`, { capacity: 2 });
  assert.equal(lower.status, 409);

  // Bulk set_capacity below booked also rejected cleanly
  const bulkLower = await apiA("POST", "/api/slots/bulk", { date: targetDate, action: "set_capacity", capacity: 1 });
  assert.equal(bulkLower.status, 409);

  // Dashboard GET /api/slots shows Full + left=0 + who booked
  const page = await apiA("GET", `/api/slots?date=${targetDate}`);
  assert.equal(page.status, 200);
  const slotRow = page.json.slots.find((s: any) => s.id === cap3SlotId);
  assert.equal(slotRow.booked, 3);
  assert.equal(slotRow.left, 0);
  assert.equal(slotRow.status, "full");
  assert.equal(slotRow.bookings.length, 3);
  assert.ok(slotRow.bookings.some((b: any) => b.patientName === "Caller 1"));

  // AI stops offering full slot
  const checkCall = await internal("/calls/start", { direction: "INBOUND", from: `+1210552${rand4()}`, to: clinicANum });
  const avail = await internal("/tools/get_available_slots", { callId: checkCall.json.callId, args: { date: targetDate } });
  assert.ok(!avail.json.slots.some((s: any) => s.slot_id === cap3SlotId));
});

test("concurrent book_slot requests never overbook under contention", async () => {
  // Spawn 5 simultaneous call sessions trying to book the same slot (capacity=2)
  const starts = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      internal("/calls/start", { direction: "INBOUND", from: `+1210553${idx}${rand4().slice(0, 3)}`, to: clinicANum }),
    ),
  );
  const responses = await Promise.all(
    starts.map((s, idx) =>
      internal("/tools/book_slot", {
        callId: s.json.callId,
        args: { slot_id: concurrentSlotId, patient_name: `Race Patient ${idx}`, reason: "Check-up" },
      }),
    ),
  );

  const succeeded = responses.filter((r) => r.json.ok === true);
  const full = responses.filter((r) => r.json.ok === false && r.json.error === "slot_full");

  assert.equal(succeeded.length, 2, `Expected exactly 2 bookings, got ${succeeded.length}`);
  assert.equal(full.length, 3, `Expected exactly 3 slot_full responses, got ${full.length}`);
  for (const r of full) {
    assert.ok(Array.isArray(r.json.alternatives) && r.json.alternatives.length > 0 && r.json.alternatives.length <= 3);
    assert.ok(!r.json.alternatives.some((a: any) => a.slot_id === concurrentSlotId));
  }

  const dbCount = await db.query.appointments.findMany({
    where: and(eq(schema.appointments.slotId, concurrentSlotId), eq(schema.appointments.status, "BOOKED")),
  });
  assert.equal(dbCount.length, 2, "Database never overbooks beyond capacity=2");
});

test("staff booking, override, cancel, no-show, reschedule, delete-with-confirm, and clinic isolation", async () => {
  // Clinic B cannot touch Clinic A slots
  const crossGet = await apiB("GET", `/api/slots?date=${targetDate}`);
  assert.equal(crossGet.status, 200);
  assert.equal(crossGet.json.slots.length, 0, "Clinic B only sees its own slots");

  const crossPatch = await apiB("PATCH", `/api/slots/${altSlot1Id}`, { capacity: 10 });
  assert.equal(crossPatch.status, 404);

  const crossDelete = await apiB("DELETE", `/api/slots/${altSlot1Id}`);
  assert.equal(crossDelete.status, 404);

  const crossCallB = await internal("/calls/start", { direction: "INBOUND", from: `+1210554${rand4()}`, to: clinicBNum });
  const crossBook = await internal("/tools/book_slot", {
    callId: crossCallB.json.callId,
    args: { slot_id: altSlot1Id, patient_name: "Cross Tenant" },
  });
  assert.equal(crossBook.json.ok, false);
  assert.equal(crossBook.json.error, "slot_not_found");

  // Staff books 2 appointments on altSlot1Id (capacity=2), then 3rd requires override
  const b1 = await apiA("POST", "/api/appointments", { phone: "+12105559001", firstName: "StaffOne", slotId: altSlot1Id });
  const b2 = await apiA("POST", "/api/appointments", { phone: "+12105559002", firstName: "StaffTwo", slotId: altSlot1Id });
  assert.equal(b1.status, 201);
  assert.equal(b2.status, 201);

  const b3NoOverride = await apiA("POST", "/api/appointments", { phone: "+12105559003", firstName: "StaffThree", slotId: altSlot1Id });
  assert.equal(b3NoOverride.status, 409);
  assert.equal(b3NoOverride.json.details?.requiresOverride, true);

  const b3Override = await apiA("POST", "/api/appointments", {
    phone: "+12105559003", firstName: "StaffThree", slotId: altSlot1Id, override: true,
  });
  assert.equal(b3Override.status, 201);

  // Cancel frees a seat
  await apiA("PATCH", `/api/appointments/${b3Override.json.id}/status`, { status: "CANCELLED" });
  let slotPage = await apiA("GET", `/api/slots?date=${targetDate}`);
  let alt1 = slotPage.json.slots.find((s: any) => s.id === altSlot1Id);
  assert.equal(alt1.booked, 2);

  // No-show does NOT free a seat
  await apiA("PATCH", `/api/appointments/${b2.json.id}/status`, { status: "NO_SHOW" });
  slotPage = await apiA("GET", `/api/slots?date=${targetDate}`);
  alt1 = slotPage.json.slots.find((s: any) => s.id === altSlot1Id);
  assert.equal(alt1.booked, 2, "NO_SHOW continues to occupy seat");

  // Reschedule moves seat from altSlot1Id -> altSlot2Id
  const resched = await apiA("POST", `/api/appointments/${b1.json.id}/reschedule`, { slotId: altSlot2Id });
  assert.equal(resched.status, 200);
  slotPage = await apiA("GET", `/api/slots?date=${targetDate}`);
  alt1 = slotPage.json.slots.find((s: any) => s.id === altSlot1Id);
  assert.equal(alt1.booked, 1);
  assert.equal(alt1.left, 1);

  const pageDay2 = await apiA("GET", `/api/slots?date=${secondDate}`);
  const alt2 = pageDay2.json.slots.find((s: any) => s.id === altSlot2Id);
  assert.equal(alt2.booked, 1);

  // Delete booked slot requires confirm -> marks NEEDS_RESCHEDULE + creates notification
  const delNeedConfirm = await apiA("DELETE", `/api/slots/${altSlot2Id}`);
  assert.equal(delNeedConfirm.status, 409);
  assert.equal(delNeedConfirm.json.details?.requiresConfirm, true);

  const delConfirmed = await apiA("DELETE", `/api/slots/${altSlot2Id}?confirm=true`);
  assert.equal(delConfirmed.status, 200);
  assert.equal(delConfirmed.json.affectedAppointments, 1);

  const updatedAppt = await apiA("GET", `/api/appointments/${resched.json.id}`);
  assert.equal(updatedAppt.status, 200);
  assert.equal(updatedAppt.json.status, "NEEDS_RESCHEDULE");
  assert.equal(updatedAppt.json.slotId, null);

  const notifs = await apiA("GET", "/api/notifications");
  assert.equal(notifs.status, 200);
  assert.ok(notifs.json.some((n: any) => n.type === "SLOT_DELETED"));

  // Bulk open/close/delete empty slot
  const bulkClose = await apiA("POST", "/api/slots/bulk", { date: secondDate, action: "close_all" });
  assert.equal(bulkClose.status, 200);
  assert.equal(bulkClose.json.slots[0].isOpen, false);

  const delEmpty = await apiA("DELETE", `/api/slots/${deleteSlotId}`);
  assert.equal(delEmpty.status, 200);

  // Settings slotWindowDays updates valid range
  const setWin = await apiA("PATCH", "/api/settings", { slotWindowDays: 14 });
  assert.equal(setWin.status, 200);
  assert.equal(setWin.json.slotWindowDays, 14);
  const extendedDay = DateTime.now().setZone(tz).plus({ days: 10 }).toISODate()!;
  const okExtended = await apiA("POST", "/api/slots", { date: extendedDay, time: "10:00", capacity: 1 });
  assert.equal(okExtended.status, 201);

  // Dashboard metrics still work
  const dash = await apiA("GET", "/api/dashboard");
  assert.equal(dash.status, 200);
  assert.ok(dash.json.today !== undefined);
  assert.ok(Array.isArray(dash.json.upcoming));
  assert.ok(Array.isArray(dash.json.last7));
});

test("booking for another patient from same phone keeps separate appointment names & rejects placeholders", async () => {
  const familySlotRes = await apiA("POST", "/api/slots", { date: secondDate, time: "16:00", capacity: 3 });
  assert.equal(familySlotRes.status, 201);
  const fSlotId = familySlotRes.json.id;

  const sharedPhone = `+1210559${rand4()}`;

  // Placeholder name rejected
  const c0 = await internal("/calls/start", { direction: "INBOUND", from: sharedPhone, to: clinicANum });
  const placeholder = await internal("/tools/book_slot", {
    callId: c0.json.callId,
    args: { slot_id: fSlotId, patient_name: "Patient", reason: "Cleaning" },
  });
  assert.equal(placeholder.json.ok, false);

  // First booking for Ratan
  const c1 = await internal("/calls/start", { direction: "INBOUND", from: sharedPhone, to: clinicANum });
  const b1 = await internal("/tools/book_slot", {
    callId: c1.json.callId,
    args: { slot_id: fSlotId, patient_name: "Ratan Shukla", reason: "Checkup" },
  });
  assert.equal(b1.json.ok, true);

  // Second call from SAME phone number receives NO stored name in session and books for Priya
  const c2 = await internal("/calls/start", { direction: "INBOUND", from: sharedPhone, to: clinicANum });
  assert.equal(c2.json.patient?.firstName, undefined, "inbound call must never expose or prefill stored name");
  const b2 = await internal("/tools/book_slot", {
    callId: c2.json.callId,
    args: { slot_id: fSlotId, patient_name: "Priya Sharma", reason: "Cleaning" },
  });
  assert.equal(b2.json.ok, true);

  // Dashboard GET /api/slots shows BOTH distinct patient names accurately
  const page = await apiA("GET", `/api/slots?date=${secondDate}`);
  const row = page.json.slots.find((s: any) => s.id === fSlotId);
  assert.equal(row.booked, 2);
  assert.deepEqual(
    row.bookings.map((b: any) => b.patientName),
    ["Ratan Shukla", "Priya Sharma"],
  );
});

