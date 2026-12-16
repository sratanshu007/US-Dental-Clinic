import { pool } from "./index";

/**
 * Idempotently ensures additive NexHealth PMS schema objects exist on startup.
 * Safe alongside `drizzle-kit migrate`, and prevents 500 errors if a VPS process
 * restarts via `node dist/server.js` / PM2 before `drizzle-kit migrate` was run manually.
 */
export async function ensureNexhealthSchema(): Promise<void> {
  const reg = await pool.query<{ tbl: string | null }>(`SELECT to_regclass('public.clinics') AS tbl`);
  if (!reg.rows[0]?.tbl) {
    console.warn("[db] clinics table missing — run `npx drizzle-kit migrate` to initialize the database.");
    return;
  }

  // Enum additions run cleanly as single statements outside a multi-statement transaction
  await pool.query(`ALTER TYPE "public"."pms_type" ADD VALUE IF NOT EXISTS 'NEXHEALTH'`);

  await pool.query(`
    ALTER TABLE "clinics"
      ADD COLUMN IF NOT EXISTS "pms_subdomain" text,
      ADD COLUMN IF NOT EXISTS "pms_location_id" text,
      ADD COLUMN IF NOT EXISTS "pms_operatory_id" text,
      ADD COLUMN IF NOT EXISTS "pms_sync_enabled" boolean DEFAULT false NOT NULL,
      ADD COLUMN IF NOT EXISTS "pms_service_map" jsonb DEFAULT '{}'::jsonb NOT NULL,
      ADD COLUMN IF NOT EXISTS "pms_webhook_subscribed_at" timestamp with time zone,
      ADD COLUMN IF NOT EXISTS "pms_master_cache_json" jsonb;
  `);

  await pool.query(`ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "pms_patient_id" text;`);

  await pool.query(`
    ALTER TABLE "appointments"
      ADD COLUMN IF NOT EXISTS "pms_appointment_id" text,
      ADD COLUMN IF NOT EXISTS "pms_foreign_id" text,
      ADD COLUMN IF NOT EXISTS "pms_sync_status" text,
      ADD COLUMN IF NOT EXISTS "confirmation_sms_sent_at" timestamp with time zone;
  `);

  await pool.query(`ALTER TABLE "calls" ADD COLUMN IF NOT EXISTS "pms_slot_lookups" integer DEFAULT 0 NOT NULL;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS "integration_tokens" (
      "key" text PRIMARY KEY NOT NULL,
      "token_enc" text NOT NULL,
      "expires_at" timestamp with time zone NOT NULL,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS "pms_webhook_events" (
      "id" text PRIMARY KEY NOT NULL,
      "provider" text DEFAULT 'NEXHEALTH' NOT NULL,
      "event_key" text NOT NULL UNIQUE,
      "event_name" text NOT NULL,
      "subdomain" text,
      "external_id" text,
      "payload_json" jsonb NOT NULL,
      "status" text DEFAULT 'PENDING' NOT NULL,
      "attempts" integer DEFAULT 0 NOT NULL,
      "last_error" text,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL,
      "processed_at" timestamp with time zone
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS "pms_call_logs" (
      "id" text PRIMARY KEY NOT NULL,
      "clinic_id" text REFERENCES "public"."clinics"("id") ON DELETE cascade,
      "provider" text DEFAULT 'NEXHEALTH' NOT NULL,
      "kind" text NOT NULL,
      "endpoint" text NOT NULL,
      "status_code" integer,
      "latency_ms" integer,
      "ok" boolean DEFAULT true NOT NULL,
      "cost_cents" integer DEFAULT 10 NOT NULL,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL
    );
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS "pms_call_logs_clinic_created" ON "pms_call_logs" USING btree ("clinic_id","created_at");`);
  await pool.query(`CREATE INDEX IF NOT EXISTS "pms_webhook_status_created" ON "pms_webhook_events" USING btree ("status","created_at");`);
  await pool.query(`CREATE INDEX IF NOT EXISTS "appointments_pms_appt_idx" ON "appointments" USING btree ("pms_appointment_id");`);
}
