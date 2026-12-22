// Offline unit tests for NexHealth client, token caching/refresh, signature verification, and plan gating.
import "./_env";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { config } from "../src/config";
import { db } from "../src/db";
import {
  clearMemTokenCache,
  findOrCreateNexPatient,
  getBearerToken,
  isLiveNexhealthClinic,
  listInstitutions,
  NexhealthError,
  nexRequest,
} from "../src/services/nexhealth";
import { computeNexhealthEventKey, verifyNexhealthSignature } from "../src/routes/webhooks";

const origFetch = globalThis.fetch;
const origQueryTokenFindFirst = db.query.integrationTokens.findFirst;
const origInsert = db.insert;
const origUpdate = db.update;
const origDelete = db.delete;

before(() => {
  config.nexhealth.apiKey = "nex-test-api-key";
  config.nexhealth.apiVersion = "v3.0.0";
  config.nexhealth.apiUrl = "https://nexhealth.example.test";
  config.nexhealth.webhookSecret = "wh_nex_test_secret_123";

  // Stub DB calls used for token cache & non-PHI call logs so these unit tests run completely offline
  (db.query.integrationTokens as any).findFirst = async () => null;
  (db as any).insert = () => ({
    values: () => ({
      onConflictDoUpdate: async () => [],
      catch: () => {},
    }),
  });
  (db as any).update = () => ({
    set: () => ({
      where: async () => [],
    }),
  });
  (db as any).delete = () => ({
    where: () => ({ catch: () => {} }),
  });
});

after(() => {
  globalThis.fetch = origFetch;
  (db.query.integrationTokens as any).findFirst = origQueryTokenFindFirst;
  (db as any).insert = origInsert;
  (db as any).update = origUpdate;
  (db as any).delete = origDelete;
  clearMemTokenCache();
});

test("isLiveNexhealthClinic respects plan, pmsType, syncEnabled flag, and required IDs", () => {
  const base = { pmsType: "NEXHEALTH" as const, pmsSyncEnabled: true, pmsSubdomain: "sub1", pmsLocationId: "123", plan: "GROWTH" as const };
  assert.equal(isLiveNexhealthClinic(base), true);
  assert.equal(isLiveNexhealthClinic({ ...base, plan: "PRO" }), true);
  assert.equal(isLiveNexhealthClinic({ ...base, plan: "STARTER" }), false);
  assert.equal(isLiveNexhealthClinic({ ...base, pmsSyncEnabled: false }), false);
  assert.equal(isLiveNexhealthClinic({ ...base, pmsType: "OPEN_DENTAL" }), false);
  assert.equal(isLiveNexhealthClinic({ ...base, pmsType: "NONE" }), false);
  assert.equal(isLiveNexhealthClinic({ ...base, pmsSubdomain: null }), false);
  assert.equal(isLiveNexhealthClinic({ ...base, pmsLocationId: null }), false);
});

test("getBearerToken caches token across calls and auto-refreshes once on 401", async () => {
  clearMemTokenCache();
  let authCalls = 0;
  let instCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers["Nex-Api-Version"], "v3.0.0");

    if (url.endsWith("/authenticates")) {
      authCalls++;
      assert.equal(headers.Authorization, "nex-test-api-key");
      return new Response(JSON.stringify({ code: true, data: { token: `tok-${authCalls}` } }), { status: 201 });
    }
    if (url.includes("/institutions")) {
      instCalls++;
      // Simulate expired token on the very first call using tok-1 -> forces refresh to tok-2
      if (instCalls === 2) {
        return new Response(JSON.stringify({ code: false, error: ["expired"] }), { status: 401 });
      }
      const expected = instCalls === 1 ? "Bearer tok-1" : "Bearer tok-2";
      assert.equal(headers.Authorization, expected);
      return new Response(JSON.stringify({ code: true, data: [{ id: 1, subdomain: "demo_clinic", name: "Demo", locations: [{ id: 10, name: "Main" }] }] }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const t1 = await getBearerToken();
  const t2 = await getBearerToken();
  assert.equal(t1, "tok-1");
  assert.equal(t2, "tok-1");
  assert.equal(authCalls, 1, "token cached, no second /authenticates");

  const insts1 = await listInstitutions();
  assert.equal(insts1[0].subdomain, "demo_clinic");
  assert.equal(insts1[0].locations[0].id, "10");

  // Second call simulates 401 expiry -> auto re-auths to tok-2 and succeeds
  const insts2 = await listInstitutions();
  assert.equal(insts2.length, 1);
  assert.equal(authCalls, 2);
});

test("nexRequest classifies 409 / slot overlap as SLOT_TAKEN without failing other errors", async () => {
  clearMemTokenCache();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/authenticates")) {
      return new Response(JSON.stringify({ data: { token: "tok-x" } }), { status: 201 });
    }
    return new Response(JSON.stringify({ code: false, error: ["Selected slot is already booked"] }), { status: 422 });
  }) as typeof fetch;

  await assert.rejects(
    () => nexRequest("POST", "/appointments", { maxRetries: 0, body: {} }),
    (e: unknown) => e instanceof NexhealthError && e.code === "SLOT_TAKEN",
  );
});

test("verifyNexhealthSignature enforces HMAC-SHA256 (hex, sha256=, base64) and rejects tampered bodies", () => {
  const raw = Buffer.from(JSON.stringify({ event: "appointment_insertion.complete", data: { appt: { id: 99, foreign_id: "F-99" } } }));
  const sigHex = crypto.createHmac("sha256", "wh_nex_test_secret_123").update(raw).digest("hex");
  const sigB64 = crypto.createHmac("sha256", "wh_nex_test_secret_123").update(raw).digest("base64");

  assert.equal(verifyNexhealthSignature(raw, sigHex), true);
  assert.equal(verifyNexhealthSignature(raw, `sha256=${sigHex}`), true);
  assert.equal(verifyNexhealthSignature(raw, sigB64), true);
  assert.equal(verifyNexhealthSignature(raw, undefined), false);
  assert.equal(verifyNexhealthSignature(raw, "0".repeat(64)), false);
  assert.equal(verifyNexhealthSignature(Buffer.from("tampered"), sigHex), false);
});

test("computeNexhealthEventKey deduplicates identical webhook deliveries deterministically", () => {
  const payload = { event: "appointment_insertion.complete", data: { appt: { id: 42, updated_at: "2026-12-16T15:00:00Z" } } };
  const raw = Buffer.from(JSON.stringify(payload));
  const k1 = computeNexhealthEventKey(raw, payload);
  const k2 = computeNexhealthEventKey(raw, payload);
  const k3 = computeNexhealthEventKey(raw, { ...payload, event: "appointment_insertion.failed" });
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
});

test("findOrCreateNexPatient retries with fallback email when NexHealth returns 400 Missing parameter patient[email]", async () => {
  clearMemTokenCache();
  const postBodies: any[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/authenticates")) {
      return new Response(JSON.stringify({ code: true, data: { token: "tok-email" } }), { status: 201 });
    }
    if (url.includes("/patients?") && init?.method === "GET") {
      return new Response(JSON.stringify({ code: true, data: [] }), { status: 200 });
    }
    if (url.includes("/patients?") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body));
      postBodies.push(parsed);
      if (!parsed.patient.email) {
        return new Response(JSON.stringify({ code: false, error: ["Missing parameter patient[email]"] }), { status: 400 });
      }
      return new Response(JSON.stringify({ code: true, data: { user: { id: 901 } } }), { status: 201 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const id = await findOrCreateNexPatient(
    {
      id: "clinic-1", pmsSubdomain: "demo_dental", pmsLocationId: "123", pmsProviderMap: { p1: "83" },
      pmsMasterCacheJson: null, dobEnc: null,
    } as any,
    {
      id: "pat_1234567890", phone: "+17712221044", firstName: "Mike", lastName: "Unknown",
      email: null, dobEnc: null, pmsPatientId: null,
    } as any,
  );
  assert.equal(id, "901");
  assert.equal(postBodies.length, 2);
  assert.equal(postBodies[0].patient.email, undefined);
  assert.match(postBodies[1].patient.email, /^noemail\+7712221044@/);
});
