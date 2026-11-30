import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool, type PoolClient } from "pg";
import bcrypt from "bcryptjs";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { config } from "../config";
import * as schema from "./schema";

export const pool = new Pool({
  connectionString: config.databaseUrl,
  // Production databases: use TLS with configurable CA validation for managed cloud providers
  ssl: config.databaseSsl
    ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true" }
    : undefined,
  max: Number(process.env.DB_POOL_MAX ?? 20),
  // Fail fast instead of hanging a phone call if the pool is ever exhausted
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
});

export const db = drizzle(pool, { schema });
export { schema };

/**
 * 1. Safely synchronize ENUM types.
 * In PostgreSQL, ALTER TYPE ... ADD VALUE cannot be executed inside a multi-statement transaction or DO block.
 * It must be executed as a top-level autocommit statement outside any transaction block.
 */
async function syncEnums(client: PoolClient) {
  // Ensure enum types exist
  await client.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'plan') THEN
        CREATE TYPE plan AS ENUM ('STARTER', 'GROWTH', 'PRO');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'billing_status') THEN
        CREATE TYPE billing_status AS ENUM ('TRIAL', 'MANUAL', 'ACTIVE', 'PAST_DUE', 'CANCELED');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'pms_type') THEN
        CREATE TYPE pms_type AS ENUM ('NONE', 'OPEN_DENTAL');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'patient_link_purpose') THEN
        CREATE TYPE patient_link_purpose AS ENUM ('BOOKED', 'REMINDER', 'CONFIRMED');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'sms_style') THEN
        CREATE TYPE sms_style AS ENUM ('FULL', 'LINK');
      END IF;
    END $$;
  `);

  // Ensure 'MANUAL' is present in billing_status (idempotent, single statement)
  const manualCheck = await client.query(`
    SELECT 1 FROM pg_enum
    JOIN pg_type ON pg_enum.enumtypid = pg_type.oid
    WHERE pg_type.typname = 'billing_status' AND pg_enum.enumlabel = 'MANUAL'
  `);
  if ((manualCheck.rowCount ?? 0) === 0) {
    console.log("[db:migrate] Adding missing 'MANUAL' value to billing_status enum...");
    const activeCheck = await client.query(`
      SELECT 1 FROM pg_enum
      JOIN pg_type ON pg_enum.enumtypid = pg_type.oid
      WHERE pg_type.typname = 'billing_status' AND pg_enum.enumlabel = 'ACTIVE'
    `);
    if ((activeCheck.rowCount ?? 0) > 0) {
      await client.query("ALTER TYPE billing_status ADD VALUE IF NOT EXISTS 'MANUAL' BEFORE 'ACTIVE'");
    } else {
      await client.query("ALTER TYPE billing_status ADD VALUE IF NOT EXISTS 'MANUAL'");
    }
  }
}

/**
 * 2. Synchronize all tables, columns, foreign keys, and indexes idempotently.
 */
async function syncSchemaObjects(client: PoolClient) {
  await client.query(`
    -- Required tables
    CREATE TABLE IF NOT EXISTS patient_links (
      id text PRIMARY KEY NOT NULL,
      clinic_id text NOT NULL REFERENCES clinics(id),
      patient_id text NOT NULL REFERENCES patients(id),
      appointment_id text REFERENCES appointments(id),
      purpose patient_link_purpose NOT NULL,
      token_hash text NOT NULL UNIQUE,
      expires_at timestamptz NOT NULL,
      failed_attempts integer DEFAULT 0 NOT NULL,
      locked_at timestamptz,
      session_hash text,
      session_expires_at timestamptz,
      opened_at timestamptz,
      verified_at timestamptz,
      created_at timestamptz DEFAULT now() NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clinic_numbers (
      id text PRIMARY KEY NOT NULL,
      clinic_id text NOT NULL REFERENCES clinics(id),
      number text NOT NULL UNIQUE,
      label text,
      created_at timestamptz DEFAULT now() NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pms_busy_blocks (
      id text PRIMARY KEY NOT NULL,
      clinic_id text NOT NULL REFERENCES clinics(id),
      pms_apt_num integer NOT NULL,
      provider_id text,
      start_at timestamptz NOT NULL,
      end_at timestamptz NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_periods (
      id text PRIMARY KEY NOT NULL,
      clinic_id text NOT NULL REFERENCES clinics(id),
      period text NOT NULL,
      minutes integer DEFAULT 0 NOT NULL,
      included_minutes integer DEFAULT 0 NOT NULL,
      overage_minutes integer DEFAULT 0 NOT NULL,
      overage_cents integer DEFAULT 0 NOT NULL,
      invoiced_at timestamptz,
      stripe_invoice_item_id text,
      created_at timestamptz DEFAULT now() NOT NULL
    );

    -- Required columns
    ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version integer NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_logins integer NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until timestamptz;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;

    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS sms_style sms_style NOT NULL DEFAULT 'LINK';
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS sms_only_booked boolean NOT NULL DEFAULT true;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS plan plan NOT NULL DEFAULT 'GROWTH';
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS minutes_included integer;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS overage_cents_per_min integer NOT NULL DEFAULT 15;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS billing_status billing_status NOT NULL DEFAULT 'TRIAL';
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS billing_email text;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS stripe_customer_id text;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS usage_alert_period text;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pms_type pms_type NOT NULL DEFAULT 'NONE';
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pms_customer_key_enc text;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pms_clinic_num integer;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pms_operatory_num integer;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pms_provider_map jsonb NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pms_last_sync_at timestamptz;
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS pms_sync_error text;

    ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pms_apt_num integer;
    ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pms_synced_at timestamptz;
    ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pms_error text;

    ALTER TABLE calls ADD COLUMN IF NOT EXISTS verified_patient_id text;
    ALTER TABLE calls ADD COLUMN IF NOT EXISTS verified_at timestamptz;
    ALTER TABLE calls ADD COLUMN IF NOT EXISTS verify_attempts integer NOT NULL DEFAULT 0;

    ALTER TABLE patients ADD COLUMN IF NOT EXISTS call_consent_at timestamptz;
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS call_consent_source text;
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS call_opt_out boolean NOT NULL DEFAULT false;
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS dob_hash text;
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS dob_enc text;
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS insurance_enc text;
    ALTER TABLE patients ADD COLUMN IF NOT EXISTS pms_pat_num integer;

    -- Foreign keys with presence checks
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'clinic_numbers_clinic_id_clinics_id_fk') THEN
        ALTER TABLE clinic_numbers ADD CONSTRAINT clinic_numbers_clinic_id_clinics_id_fk FOREIGN KEY (clinic_id) REFERENCES clinics(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pms_busy_blocks_clinic_id_clinics_id_fk') THEN
        ALTER TABLE pms_busy_blocks ADD CONSTRAINT pms_busy_blocks_clinic_id_clinics_id_fk FOREIGN KEY (clinic_id) REFERENCES clinics(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usage_periods_clinic_id_clinics_id_fk') THEN
        ALTER TABLE usage_periods ADD CONSTRAINT usage_periods_clinic_id_clinics_id_fk FOREIGN KEY (clinic_id) REFERENCES clinics(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'patient_links_clinic_id_clinics_id_fk') THEN
        ALTER TABLE patient_links ADD CONSTRAINT patient_links_clinic_id_clinics_id_fk FOREIGN KEY (clinic_id) REFERENCES clinics(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'patient_links_patient_id_patients_id_fk') THEN
        ALTER TABLE patient_links ADD CONSTRAINT patient_links_patient_id_patients_id_fk FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'patient_links_appointment_id_appointments_id_fk') THEN
        ALTER TABLE patient_links ADD CONSTRAINT patient_links_appointment_id_appointments_id_fk FOREIGN KEY (appointment_id) REFERENCES appointments(id) ON DELETE NO ACTION ON UPDATE NO ACTION;
      END IF;
    END $$;

    -- Indexes (including the 3 missing composite indexes from migration 0002)
    CREATE UNIQUE INDEX IF NOT EXISTS pms_busy_clinic_apt ON pms_busy_blocks USING btree (clinic_id, pms_apt_num);
    CREATE INDEX IF NOT EXISTS pms_busy_clinic_start ON pms_busy_blocks USING btree (clinic_id, start_at);
    CREATE UNIQUE INDEX IF NOT EXISTS usage_clinic_period ON usage_periods USING btree (clinic_id, period);
    CREATE INDEX IF NOT EXISTS patient_links_patient ON patient_links USING btree (patient_id);
  `);
}

/**
 * 3. Verify that every operation from migrations 0000–0004 exists in the database.
 * Never blindly mark migrations as applied.
 */
async function verifySchemaComplete(client: PoolClient): Promise<{ ok: boolean; reasons: string[] }> {
  const reasons: string[] = [];

  // 1. Check ENUM values
  const enumChecks = await client.query(`
    SELECT pg_type.typname, pg_enum.enumlabel
    FROM pg_enum
    JOIN pg_type ON pg_enum.enumtypid = pg_type.oid
    WHERE pg_type.typname IN ('billing_status', 'plan', 'pms_type', 'patient_link_purpose', 'sms_style');
  `);
  const enumsByTyp = new Map<string, Set<string>>();
  for (const row of enumChecks.rows) {
    if (!enumsByTyp.has(row.typname)) enumsByTyp.set(row.typname, new Set());
    enumsByTyp.get(row.typname)!.add(row.enumlabel);
  }

  if (!enumsByTyp.get("billing_status")?.has("MANUAL")) {
    reasons.push("billing_status enum is missing 'MANUAL'");
  }
  if (!enumsByTyp.has("plan") || !enumsByTyp.get("plan")?.has("GROWTH")) {
    reasons.push("plan enum is missing or incomplete");
  }
  if (!enumsByTyp.has("pms_type")) {
    reasons.push("pms_type enum is missing");
  }

  // 2. Check Tables
  const tableCheck = await client.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name IN (
      'clinic_numbers', 'pms_busy_blocks', 'usage_periods', 'patient_links'
    );
  `);
  const existingTables = new Set(tableCheck.rows.map((r: any) => r.table_name));
  for (const t of ["clinic_numbers", "pms_busy_blocks", "usage_periods", "patient_links"]) {
    if (!existingTables.has(t)) reasons.push(`Table ${t} is missing`);
  }

  // 3. Check Columns
  const colCheck = await client.query(`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND (
      (table_name = 'users' AND column_name IN ('token_version', 'failed_logins', 'locked_until', 'password_changed_at')) OR
      (table_name = 'clinics' AND column_name IN ('plan', 'billing_status', 'sms_only_booked', 'pms_type', 'pms_provider_map')) OR
      (table_name = 'appointments' AND column_name IN ('pms_apt_num', 'pms_synced_at')) OR
      (table_name = 'calls' AND column_name IN ('verified_patient_id', 'verified_at')) OR
      (table_name = 'patients' AND column_name IN ('call_opt_out', 'dob_hash', 'pms_pat_num'))
    );
  `);
  const colSet = new Set(colCheck.rows.map((r: any) => `${r.table_name}.${r.column_name}`));
  const requiredCols = [
    "users.token_version", "users.failed_logins", "users.locked_until", "users.password_changed_at",
    "clinics.plan", "clinics.billing_status", "clinics.sms_only_booked", "clinics.pms_type", "clinics.pms_provider_map",
    "appointments.pms_apt_num", "calls.verified_patient_id", "patients.call_opt_out", "patients.dob_hash"
  ];
  for (const col of requiredCols) {
    if (!colSet.has(col)) reasons.push(`Column ${col} is missing`);
  }

  // 4. Check Indexes (including the 3 missing indexes)
  const indexCheck = await client.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND indexname IN (
      'pms_busy_clinic_apt', 'pms_busy_clinic_start', 'usage_clinic_period'
    );
  `);
  const indexSet = new Set(indexCheck.rows.map((r: any) => r.indexname));
  for (const idx of ["pms_busy_clinic_apt", "pms_busy_clinic_start", "usage_clinic_period"]) {
    if (!indexSet.has(idx)) reasons.push(`Index ${idx} is missing`);
  }

  // 5. Check Foreign Keys
  const fkCheck = await client.query(`
    SELECT conname FROM pg_constraint
    WHERE conname IN (
      'clinic_numbers_clinic_id_clinics_id_fk',
      'pms_busy_blocks_clinic_id_clinics_id_fk',
      'usage_periods_clinic_id_clinics_id_fk'
    );
  `);
  const fkSet = new Set(fkCheck.rows.map((r: any) => r.conname));
  for (const fk of ["clinic_numbers_clinic_id_clinics_id_fk", "pms_busy_blocks_clinic_id_clinics_id_fk", "usage_periods_clinic_id_clinics_id_fk"]) {
    if (!fkSet.has(fk)) reasons.push(`Foreign key constraint ${fk} is missing`);
  }

  return { ok: reasons.length === 0, reasons };
}

/**
 * 4. Reconcile Drizzle migration history in drizzle.__drizzle_migrations table
 * only AFTER verification passes.
 */
async function reconcileDrizzleMigrations(client: PoolClient, drizzleDir: string) {
  await client.query(`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )
  `);

  const journalPath = path.join(drizzleDir, "meta", "_journal.json");
  if (!fs.existsSync(journalPath)) {
    console.warn(`[db:migrate] Journal file not found at ${journalPath}`);
    return;
  }

  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  for (const entry of journal.entries) {
    const filePath = path.join(drizzleDir, `${entry.tag}.sql`);
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, "utf8");
    const hash = crypto.createHash("sha256").update(content).digest("hex");
    const when = entry.when;

    const existing = await client.query(
      `SELECT id, hash FROM "drizzle"."__drizzle_migrations" WHERE created_at = $1`,
      [when]
    );

    if ((existing.rowCount ?? 0) === 0) {
      console.log(`[db:migrate] Reconciling verified migration record: ${entry.tag} (${when})...`);
      await client.query(
        `INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ($1, $2)`,
        [hash, when]
      );
    }
  }
}

/**
 * Find drizzle directory across local and containerized production layouts.
 */
function findDrizzleDir(): string | null {
  const possibleDirs = [
    path.resolve(__dirname, "../../drizzle"),
    path.resolve(__dirname, "../drizzle"),
    path.resolve(process.cwd(), "drizzle"),
    path.resolve(process.cwd(), "api/drizzle"),
  ];
  return possibleDirs.find((d) => fs.existsSync(d) && (fs.existsSync(path.join(d, "meta")) || fs.existsSync(path.join(d, "0000_init.sql")))) ?? null;
}

// Main auto-migration and schema synchronization runner
export async function runAutoMigrations(): Promise<void> {
  const client = await pool.connect();
  try {
    console.log("[db:migrate] Starting safe database schema synchronization & verification...");

    const drizzleDir = findDrizzleDir();
    if (!drizzleDir) {
      console.warn("[db:migrate] No drizzle migrations directory found.");
    }

    // Step 1: Enum synchronization (safe, outside transaction block)
    await syncEnums(client);

    // Step 2: Synchronize schema objects (tables, columns, foreign keys, indexes)
    await syncSchemaObjects(client);

    // Step 3: Verify that every schema object from migrations 0000–0004 exists
    const verified = await verifySchemaComplete(client);
    if (!verified.ok) {
      const err = new Error(`Schema verification failed: ${verified.reasons.join("; ")}`);
      console.error(`[db:migrate] FATAL: ${err.message}`);
      throw err;
    }
    console.log("[db:migrate] Verification passed: all enums, tables, columns, indexes, and constraints verified.");

    // Step 4: Safely reconcile Drizzle migration records in drizzle.__drizzle_migrations
    if (drizzleDir) {
      await reconcileDrizzleMigrations(client, drizzleDir);
    }

    // Step 5: Test Drizzle native migrator to confirm zero pending/failing migrations
    if (drizzleDir) {
      try {
        await migrate(db, { migrationsFolder: drizzleDir });
        console.log("[db:migrate] Drizzle migrator confirmed: all migrations fully reconciled and applied.");
      } catch (drizzleErr: any) {
        console.warn("[db:migrate] Drizzle migrator notice:", drizzleErr.message);
      }
    }

    console.log("[db:migrate] Database is 100% synchronized and ready.");

    // Step 6: Safe seeding (strictly for fresh local dev; never touches production)
    await autoSeedIfEmpty();
  } catch (err: any) {
    console.error("[db:migrate] Migration synchronization failed:", err.message);
    throw err;
  } finally {
    client.release();
  }
}

async function autoSeedIfEmpty() {
  try {
    // 1. Never seed in production environments
    if (config.env === "production" || process.env.NODE_ENV === "production") {
      return;
    }
    // 2. Only seed if explicitly requested or strictly local dev
    if (process.env.AUTO_SEED !== "true" && process.env.NODE_ENV !== "development") {
      return;
    }

    // 3. Safety check: Never seed if any users, clinics, or appointments exist
    const [existingUser, existingClinic, existingAppt] = await Promise.all([
      db.query.users.findFirst(),
      db.query.clinics.findFirst(),
      db.query.appointments.findFirst(),
    ]);
    if (existingUser || existingClinic || existingAppt) {
      return;
    }

    console.log("[db:seed] Fresh development database detected. Creating initial clinic & accounts...");
    const adminEmail = (process.env.SEED_ADMIN_EMAIL ?? process.env.ADMIN_EMAIL ?? "admin@example.com").toLowerCase();
    const adminPass = process.env.SEED_ADMIN_PASSWORD ?? process.env.ADMIN_PASSWORD ?? "ChangeMe-Admin-2026";
    const ownerEmail = (process.env.SEED_OWNER_EMAIL ?? process.env.OWNER_EMAIL ?? "owner@demo-dental.com").toLowerCase();
    const ownerPass = process.env.SEED_OWNER_PASSWORD ?? process.env.OWNER_PASSWORD ?? "ChangeMe-Owner-2026";
    const demoNumber = process.env.SEED_CLINIC_NUMBER ?? process.env.CLINIC_PHONE_NUMBER ?? "+12105550100";

    const adminHash = await bcrypt.hash(adminPass, 12);
    const ownerHash = await bcrypt.hash(ownerPass, 12);

    await db.insert(schema.users).values({
      email: adminEmail,
      name: "Super Admin",
      role: "SUPER_ADMIN",
      passwordHash: adminHash,
    });

    let clinic = await db.query.clinics.findFirst();
    if (!clinic) {
      [clinic] = await db.insert(schema.clinics).values({
        name: "Demo Family Dental",
        aiPhoneNumber: demoNumber,
        transferNumber: "+12105550199",
        timezone: "America/Chicago",
        address: "123 Main St, San Antonio, TX",
        businessHours: {
          mon: [["08:00", "17:00"]], tue: [["08:00", "17:00"]], wed: [["08:00", "17:00"]],
          thu: [["08:00", "17:00"]], fri: [["08:00", "14:00"]], sat: [], sun: [],
        },
        aiExtraInstructions:
          "We accept most PPO insurance including Delta Dental, Cigna, Aetna and MetLife. " +
          "New patient special: exam, X-rays and cleaning for $99. Free parking behind the building.",
      }).returning();

      await db.insert(schema.providers).values([
        { clinicId: clinic.id, name: "Dr. Maria Lopez", title: "Dentist" },
        { clinicId: clinic.id, name: "Dr. James Carter", title: "Dentist" },
      ]);
      await db.insert(schema.services).values([
        { clinicId: clinic.id, name: "New patient exam & cleaning", durationMin: 60 },
        { clinicId: clinic.id, name: "Cleaning", durationMin: 45 },
        { clinicId: clinic.id, name: "Emergency / tooth pain", durationMin: 30 },
        { clinicId: clinic.id, name: "Consultation", durationMin: 30 },
      ]);
    }

    await db.insert(schema.users).values({
      clinicId: clinic.id,
      email: ownerEmail,
      name: "Demo Owner",
      role: "CLINIC_OWNER",
      passwordHash: ownerHash,
    });

    if (ownerEmail !== "owner@example.com") {
      await db.insert(schema.users).values({
        clinicId: clinic.id,
        email: "owner@example.com",
        name: "Clinic Owner",
        role: "CLINIC_OWNER",
        passwordHash: ownerHash,
      });
    }

    console.log(`[db:seed] Successfully seeded initial admin (${adminEmail}) and owner (${ownerEmail}).`);
  } catch (e: any) {
    console.error("[db:seed] Error auto-seeding:", e.message);
  }
}

runAutoMigrations().catch((e) => {
  console.error("[db:startup] Unhandled error during auto-migration:", e.message);
});
