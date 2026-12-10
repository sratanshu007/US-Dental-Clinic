import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { config } from "../config";
import * as schema from "./schema";

export const pool = new Pool({
  connectionString: config.databaseUrl,
  // Production databases must use TLS (HIPAA: encryption in transit).
  ssl: config.databaseSsl ? { rejectUnauthorized: true } : undefined,
  max: Number(process.env.DB_POOL_MAX ?? 20),
  // Fail fast instead of hanging a phone call if the pool is ever exhausted
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
});

export const db = drizzle(pool, { schema });
export { schema };

/**
 * Run Drizzle migrations and idempotently ensure v6/v6.1 columns/tables exist on startup,
 * so Render/container deploys never fail with missing-column 500 errors.
 */
export async function ensureSchema(): Promise<void> {
  try {
    await migrate(db, { migrationsFolder: path.resolve(__dirname, "../../drizzle") });
  } catch (err) {
    console.warn("[db] migrate warning (continuing with idempotent schema check):", (err as Error).message);
  }
  const statements = [
    `DO $$ BEGIN ALTER TYPE "public"."call_purpose" ADD VALUE IF NOT EXISTS 'RECALL'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;`,
    `ALTER TABLE "calls" ADD COLUMN IF NOT EXISTS "quality_json" jsonb;`,
    `ALTER TABLE "calls" ADD COLUMN IF NOT EXISTS "needs_review" boolean DEFAULT false NOT NULL;`,
    `ALTER TABLE "calls" ADD COLUMN IF NOT EXISTS "recording_path" text;`,
    `ALTER TABLE "calls" ADD COLUMN IF NOT EXISTS "recording_seconds" integer;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "insurance_accepted" text;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "clinic_rules" text;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "google_review_url" text;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "record_calls" boolean DEFAULT true NOT NULL;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "missed_call_text_back" boolean DEFAULT false NOT NULL;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "recall_enabled" boolean DEFAULT false NOT NULL;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "recall_months" integer DEFAULT 6 NOT NULL;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "recall_daily_limit" integer DEFAULT 25 NOT NULL;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "spanish_enabled" boolean DEFAULT false NOT NULL;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "razorpay_subscription_id" text;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "setup_progress" jsonb DEFAULT '{}'::jsonb NOT NULL;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "setup_completed_at" timestamp with time zone;`,
    `ALTER TABLE "clinics" ADD COLUMN IF NOT EXISTS "ten_dlc_info" jsonb;`,
    `ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "last_visit_at" timestamp with time zone;`,
    `ALTER TABLE "patients" ADD COLUMN IF NOT EXISTS "recall_last_at" timestamp with time zone;`,
    `CREATE TABLE IF NOT EXISTS "clinic_slots" (
      "id" text PRIMARY KEY NOT NULL,
      "clinic_id" text NOT NULL REFERENCES "public"."clinics"("id") ON DELETE cascade,
      "date" text NOT NULL,
      "time" text NOT NULL,
      "capacity" integer DEFAULT 2 NOT NULL,
      "is_open" boolean DEFAULT true NOT NULL,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL
    );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "clinic_slots_clinic_date_time_idx" ON "clinic_slots" USING btree ("clinic_id","date","time");`,
    `CREATE INDEX IF NOT EXISTS "clinic_slots_clinic_date_idx" ON "clinic_slots" USING btree ("clinic_id","date");`,
    `DROP INDEX IF EXISTS "patients_clinic_phone";`,
    `CREATE INDEX IF NOT EXISTS "patients_clinic_phone" ON "patients" USING btree ("clinic_id","phone");`,
  ];
  for (const sql of statements) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.warn("[db] ensureSchema statement warning:", (err as Error).message);
    }
  }
}
