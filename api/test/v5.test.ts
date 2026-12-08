// v5 features: call quality flags, encrypted call recordings, booking tells the AI whether a text goes out,
// clinic settings (insurance, rules, review link), review request after good feedback, missed-call text-back.
// Run with the API's test database: JOBS_ENABLED=false npm test
import "./_env";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import { and, eq } from "drizzle-orm";

const REC_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rec-test-"));
process.env.RECORDINGS_DIR = REC_DIR;

let server: Server;
let base = "";
let token = "";
let clinicId = "";
const KEY = process.env.INTERNAL_API_KEY ?? "dev-internal-key";
const CLINIC_NUMBER = `+1830557${String(Math.floor(Math.random() * 9000) + 1000)}`;
const OWNER_EMAIL = `owner5-${Date.now()}@test.local`;
const OWNER_PASS = "Test-Owner-Password-5";
const rnd = () => `+1210558${String(Math.floor(Math.random() * 9000) + 1000)}`;

let db: typeof import("../src/db")["db"];
let pool: typeof import("../src/db")["pool"];
let schema: typeof import("../src/db")["schema"];

async function call(method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + p, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, json, headers: r.headers };
}
const internal = (p: string, body: unknown) => call("POST", `/internal${p}`, body, { "X-Internal-Key": KEY });

/** A tiny valid 8 kHz 16-bit mono WAV of `seconds` silence. */
function wav(seconds: number): Buffer {
  const n = 8000 * seconds;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

before(async () => {
  ({ db, pool, schema } = await import("../src/db"));
  const { createApp } = await import("../src/app");
  const { DEFAULT_HOURS } = await import("../src/routes/admin");
  const [clinic] = await db.insert(schema.clinics).values({
    name: "V5 Dental", aiPhoneNumber: CLINIC_NUMBER, timezone: "America/Chicago",
    businessHours: { ...DEFAULT_HOURS, fri: [["08:00", "17:00"]], sat: [["08:00", "17:00"]], sun: [["08:00", "17:00"]] },
  }).returning();
  clinicId = clinic.id;
  await db.insert(schema.providers).values({ clinicId, name: "Dr. A" });
  await db.insert(schema.services).values({ clinicId, name: "Cleaning", durationMin: 45 });
  await db.insert(schema.users).values({
    clinicId, email: OWNER_EMAIL, name: "Owner", role: "CLINIC_OWNER", passwordHash: await bcrypt.hash(OWNER_PASS, 10),
  });
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const r = await call("POST", "/auth/login", { email: OWNER_EMAIL, password: OWNER_PASS });
  token = r.json.accessToken;
  assert.ok(token, JSON.stringify(r.json));
});
after(async () => {
  server.close();
  await pool.end();
  fs.rmSync(REC_DIR, { recursive: true, force: true });
});

test("recording files are encrypted and paths can't escape the folder", async () => {
  const { encryptBuffer, decryptBuffer, readRecording } = await import("../src/services/recordings");
  const plain = Buffer.from("hello recording");
  const enc = encryptBuffer(plain);
  assert.ok(!enc.includes(plain), "ciphertext doesn't contain the plain bytes");
  assert.deepEqual(decryptBuffer(enc), plain);
  const tampered = Buffer.from(enc); tampered[tampered.length - 1] ^= 1;
  assert.throws(() => decryptBuffer(tampered), "tampering is detected");
  await assert.rejects(() => readRecording("../../etc/passwd"), /Bad recording path/);
});

test("settings: insurance, rules, review link, recordings, missed-call text-back", async () => {
  const bad = await call("PATCH", "/api/settings", { googleReviewUrl: "http://not-https.example" });
  assert.equal(bad.status, 400);
  const r = await call("PATCH", "/api/settings", {
    insuranceAccepted: "Delta Dental PPO, Cigna", clinicRules: "No implants on Fridays",
    googleReviewUrl: "https://g.page/r/example", recordCalls: true, missedCallTextBack: true,
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.insuranceAccepted, "Delta Dental PPO, Cigna");
  assert.equal(r.json.features.allHours, true, "Growth is 24/7");
  const cleared = await call("PATCH", "/api/settings", { googleReviewUrl: "" });
  assert.equal(cleared.json.googleReviewUrl, null, "an empty field clears the link");
  await call("PATCH", "/api/settings", { googleReviewUrl: "https://g.page/r/example" });

  const start = await internal("/calls/start", { direction: "INBOUND", from: rnd(), to: CLINIC_NUMBER });
  assert.equal(start.json.clinic.insuranceAccepted, "Delta Dental PPO, Cigna", "the AI gets the insurance list");
  assert.equal(start.json.clinic.clinicRules, "No implants on Fridays");
  assert.equal(start.json.clinic.recordCalls, true);
});

test("plans: Starter is 24/7, Pro is $1,099", async () => {
  const { PLANS } = await import("../src/services/plans");
  assert.equal(PLANS.STARTER.allHours, true);
  assert.equal(PLANS.PRO.priceCents, 109900);
});

test("booking tells the AI whether a confirmation text is really going out", async () => {
  const start = await internal("/calls/start", { direction: "INBOUND", from: rnd(), to: CLINIC_NUMBER });
  const cid = start.json.callId;
  const svc = start.json.services[0].id;
  const avail = await internal("/tools/check_availability", { callId: cid, args: {} });
  const yes = await internal("/tools/book_appointment", { callId: cid, args: { startAt: avail.json.slots[0].startAt, firstName: "Ana", serviceId: svc, smsConsent: true } });
  assert.equal(yes.json.ok, true, JSON.stringify(yes.json));
  assert.equal(yes.json.confirmationText, true);

  const start2 = await internal("/calls/start", { direction: "INBOUND", from: rnd(), to: CLINIC_NUMBER });
  const avail2 = await internal("/tools/check_availability", { callId: start2.json.callId, args: {} });
  const no = await internal("/tools/book_appointment", { callId: start2.json.callId, args: { startAt: avail2.json.slots[1].startAt, firstName: "Bo", serviceId: svc, smsConsent: false } });
  assert.equal(no.json.ok, true, JSON.stringify(no.json));
  assert.equal(no.json.confirmationText, false, "no consent = AI must not promise a text");
});

test("call quality: a failed lookup flags the call for review", async () => {
  const start = await internal("/calls/start", { direction: "INBOUND", from: rnd(), to: CLINIC_NUMBER });
  const cid = start.json.callId;
  const end = await internal(`/calls/${cid}/end`, {
    transcript: "Caller: hi", summary: "test", durationSec: 60,
    quality: { turns: 4, maxReplyMs: 3100, slowReplies: 1, toolFailures: 1, responseFailures: 0, slowTools: 1 },
  });
  assert.equal(end.status, 200, JSON.stringify(end.json));
  const list = await call("GET", "/api/calls");
  const row = list.json.find((c: any) => c.id === cid);
  assert.equal(row.needsReview, true);
  const detail = await call("GET", `/api/calls/${cid}`);
  assert.equal(detail.json.quality.toolFailures, 1);

  const ok = await internal("/calls/start", { direction: "INBOUND", from: rnd(), to: CLINIC_NUMBER });
  await internal(`/calls/${ok.json.callId}/end`, { durationSec: 90, quality: { turns: 5, maxReplyMs: 900, slowReplies: 0, toolFailures: 0, responseFailures: 0, slowTools: 0 } });
  const clean = (await call("GET", "/api/calls")).json.find((c: any) => c.id === ok.json.callId);
  assert.equal(clean.needsReview, false);
});

test("recording: voice agent uploads, file is encrypted on disk, owner can play it, plays are audited", async () => {
  const start = await internal("/calls/start", { direction: "INBOUND", from: rnd(), to: CLINIC_NUMBER });
  const cid = start.json.callId;
  const body = wav(3);
  const up = await fetch(`${base}/internal/calls/${cid}/recording`, { method: "POST", headers: { "Content-Type": "audio/wav", "X-Internal-Key": KEY }, body: new Uint8Array(body) });
  assert.equal(up.status, 200, await up.text());
  const rowDb = await db.query.calls.findFirst({ where: eq(schema.calls.id, cid) });
  assert.equal(rowDb?.recordingSeconds, 3);
  const onDisk = fs.readFileSync(path.join(REC_DIR, rowDb!.recordingPath!));
  assert.equal(onDisk.subarray(0, 4).toString(), "DDR1");
  assert.ok(!onDisk.includes(Buffer.from("WAVE")), "the WAV header is not readable on disk");

  const noKey = await fetch(`${base}/internal/calls/${cid}/recording`, { method: "POST", headers: { "Content-Type": "audio/wav" }, body: new Uint8Array(body) });
  assert.equal(noKey.status, 401, "only the voice agent can upload");

  const play = await fetch(`${base}/api/calls/${cid}/recording`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(play.status, 200);
  assert.equal(play.headers.get("content-type"), "audio/wav");
  assert.deepEqual(Buffer.from(await play.arrayBuffer()), body);
  const anon = await fetch(`${base}/api/calls/${cid}/recording`);
  assert.equal(anon.status, 401);
  const logged = await db.query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.action, "PLAY_RECORDING"), eq(schema.auditLogs.entityId, cid)) });
  assert.ok(logged, "listening is audited");

  // Clinic turns recordings off: uploads are dropped
  await call("PATCH", "/api/settings", { recordCalls: false });
  const s2 = await internal("/calls/start", { direction: "INBOUND", from: rnd(), to: CLINIC_NUMBER });
  const up2 = await fetch(`${base}/internal/calls/${s2.json.callId}/recording`, { method: "POST", headers: { "Content-Type": "audio/wav", "X-Internal-Key": KEY }, body: new Uint8Array(body) });
  assert.equal((await up2.json()).stored, false);
  await call("PATCH", "/api/settings", { recordCalls: true });
});

test("good feedback sends the Google review link; low feedback doesn't", async () => {
  const phone = rnd();
  const start = await internal("/calls/start", { direction: "INBOUND", from: phone, to: CLINIC_NUMBER });
  const avail = await internal("/tools/check_availability", { callId: start.json.callId, args: {} });
  const b = await internal("/tools/book_appointment", { callId: start.json.callId, args: { startAt: avail.json.slots[2].startAt, firstName: "Cy", serviceId: start.json.services[0].id, smsConsent: true } });
  assert.equal(b.json.ok, true);
  const patient = await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)) });
  const fbCall = await db.insert(schema.calls).values({ clinicId, patientId: patient!.id, direction: "OUTBOUND", purpose: "FEEDBACK", fromNumber: CLINIC_NUMBER, toNumber: phone }).returning();
  const fb = await internal("/tools/save_feedback", { callId: fbCall[0].id, args: { rating: 5, comment: "great" } });
  assert.equal(fb.json.ok, true, JSON.stringify(fb.json));
  const review = await db.query.smsMessages.findFirst({ where: and(eq(schema.smsMessages.patientId, patient!.id), eq(schema.smsMessages.purpose, "REVIEW")) });
  assert.ok(review, "review link text queued");

  const fbCall2 = await db.insert(schema.calls).values({ clinicId, patientId: patient!.id, direction: "OUTBOUND", purpose: "FEEDBACK", fromNumber: CLINIC_NUMBER, toNumber: phone }).returning();
  await internal("/tools/save_feedback", { callId: fbCall2[0].id, args: { rating: 2 } });
  const reviews = await db.query.smsMessages.findMany({ where: and(eq(schema.smsMessages.patientId, patient!.id), eq(schema.smsMessages.purpose, "REVIEW")) });
  assert.equal(reviews.length, 1, "no review ask after a low score");
});

test("missed-call text-back: one text after a short call without booking, once a day", async () => {
  const phone = rnd();
  const s1 = await internal("/calls/start", { direction: "INBOUND", from: phone, to: CLINIC_NUMBER });
  await internal(`/calls/${s1.json.callId}/end`, { durationSec: 8 });
  const s2 = await internal("/calls/start", { direction: "INBOUND", from: phone, to: CLINIC_NUMBER });
  await internal(`/calls/${s2.json.callId}/end`, { durationSec: 5 });
  const patient = await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, phone)) });
  const texts = await db.query.smsMessages.findMany({ where: and(eq(schema.smsMessages.patientId, patient!.id), eq(schema.smsMessages.purpose, "MISSED_CALL")) });
  assert.equal(texts.length, 1, "only one text per day");

  // A long call is not a missed call
  const other = rnd();
  const s3 = await internal("/calls/start", { direction: "INBOUND", from: other, to: CLINIC_NUMBER });
  await internal(`/calls/${s3.json.callId}/end`, { durationSec: 120 });
  const p2 = await db.query.patients.findFirst({ where: and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phone, other)) });
  if (p2) {
    const t2 = await db.query.smsMessages.findMany({ where: and(eq(schema.smsMessages.patientId, p2.id), eq(schema.smsMessages.purpose, "MISSED_CALL")) });
    assert.equal(t2.length, 0);
  }
});
