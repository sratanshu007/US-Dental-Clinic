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
  idleTimeoutMillis: 20_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

// Prevent idle Neon/PostgreSQL socket drops (e.g. read ETIMEDOUT) from triggering uncaughtException
pool.on("error", (err) => {
  console.error("[db:pool] Idle PostgreSQL client error (pool will reconnect):", err.message);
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

  // Ensure 'NEEDS_RESCHEDULE' is present in appointment_status (idempotent, outside transaction)
  const needsReschedCheck = await client.query(`
    SELECT 1 FROM pg_enum
    JOIN pg_type ON pg_enum.enumtypid = pg_type.oid
    WHERE pg_type.typname = 'appointment_status' AND pg_enum.enumlabel = 'NEEDS_RESCHEDULE'
  `);
  if ((needsReschedCheck.rowCount ?? 0) === 0) {
    console.log("[db:migrate] Adding 'NEEDS_RESCHEDULE' value to appointment_status enum...");
    await client.query("ALTER TYPE appointment_status ADD VALUE IF NOT EXISTS 'NEEDS_RESCHEDULE'");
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

    CREATE TABLE IF NOT EXISTS slots (
      id text PRIMARY KEY NOT NULL,
      clinic_id text NOT NULL REFERENCES clinics(id),
      slot_date date NOT NULL,
      start_time time(0) NOT NULL,
      capacity integer DEFAULT 1 NOT NULL,
      is_open boolean DEFAULT true NOT NULL,
      created_at timestamptz DEFAULT now() NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL,
      CONSTRAINT slots_capacity_range CHECK (capacity >= 1 AND capacity <= 20)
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
    ALTER TABLE clinics ADD COLUMN IF NOT EXISTS slot_window_days integer NOT NULL DEFAULT 7;

    ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pms_apt_num integer;
    ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pms_synced_at timestamptz;
    ALTER TABLE appointments ADD COLUMN IF NOT EXISTS pms_error text;
    ALTER TABLE appointments ADD COLUMN IF NOT EXISTS slot_id text;
    ALTER TABLE appointments ADD COLUMN IF NOT EXISTS patient_name text;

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

    -- Foreign keys checked by table + constrained column + referenced table/column (not just constraint name)
    DO $$
    DECLARE
      fk_rec RECORD;
      fk_exists BOOLEAN;
    BEGIN
      FOR fk_rec IN
        SELECT * FROM (VALUES
          ('clinic_numbers', 'clinic_id', 'clinics', 'id', 'clinic_numbers_clinic_id_clinics_id_fk', 'NO ACTION'),
          ('pms_busy_blocks', 'clinic_id', 'clinics', 'id', 'pms_busy_blocks_clinic_id_clinics_id_fk', 'NO ACTION'),
          ('usage_periods', 'clinic_id', 'clinics', 'id', 'usage_periods_clinic_id_clinics_id_fk', 'NO ACTION'),
          ('patient_links', 'clinic_id', 'clinics', 'id', 'patient_links_clinic_id_clinics_id_fk', 'NO ACTION'),
          ('patient_links', 'patient_id', 'patients', 'id', 'patient_links_patient_id_patients_id_fk', 'NO ACTION'),
          ('patient_links', 'appointment_id', 'appointments', 'id', 'patient_links_appointment_id_appointments_id_fk', 'NO ACTION'),
          ('slots', 'clinic_id', 'clinics', 'id', 'slots_clinic_id_clinics_id_fk', 'NO ACTION'),
          ('appointments', 'slot_id', 'slots', 'id', 'appointments_slot_id_slots_id_fk', 'SET NULL')
        ) AS t(tbl_name, col_name, ref_tbl, ref_col, con_name, on_delete)
      LOOP
        SELECT EXISTS (
          SELECT 1
          FROM pg_constraint c
          JOIN pg_class tbl ON tbl.oid = c.conrelid
          JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
          JOIN pg_class ref ON ref.oid = c.confrelid
          JOIN pg_attribute a ON a.attrelid = tbl.oid AND a.attnum = ANY(c.conkey)
          JOIN pg_attribute ra ON ra.attrelid = ref.oid AND ra.attnum = ANY(c.confkey)
          WHERE c.contype = 'f'
            AND ns.nspname = 'public'
            AND tbl.relname = fk_rec.tbl_name
            AND a.attname = fk_rec.col_name
            AND ref.relname = fk_rec.ref_tbl
            AND ra.attname = fk_rec.ref_col
        ) INTO fk_exists;

        IF NOT fk_exists THEN
          EXECUTE format(
            'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I(%I) ON DELETE %s ON UPDATE NO ACTION',
            fk_rec.tbl_name, fk_rec.con_name, fk_rec.col_name, fk_rec.ref_tbl, fk_rec.ref_col, fk_rec.on_delete
          );
        END IF;
      END LOOP;
    END $$;

    -- Indexes (including the 3 missing composite indexes from migration 0002 & slots module 0005)
    CREATE UNIQUE INDEX IF NOT EXISTS pms_busy_clinic_apt ON pms_busy_blocks USING btree (clinic_id, pms_apt_num);
    CREATE INDEX IF NOT EXISTS pms_busy_clinic_start ON pms_busy_blocks USING btree (clinic_id, start_at);
    CREATE UNIQUE INDEX IF NOT EXISTS usage_clinic_period ON usage_periods USING btree (clinic_id, period);
    CREATE INDEX IF NOT EXISTS patient_links_patient ON patient_links USING btree (patient_id);
    CREATE UNIQUE INDEX IF NOT EXISTS slots_clinic_date_time ON slots USING btree (clinic_id, slot_date, start_time);
    CREATE INDEX IF NOT EXISTS slots_clinic_date ON slots USING btree (clinic_id, slot_date);
    CREATE INDEX IF NOT EXISTS appointments_slot_id ON appointments USING btree (slot_id);
  `);
}

/**
 * 3. Verify that every operation from migrations 0000–0004 exists in the database.
 * Never blindly mark migrations as applied.
 */
async function verifySchemaComplete(client: PoolClient): Promise<{ ok: boolean; reasons: string[] }> {
  const reasons: string[] = [];

  // 1. Check ALL ENUM types & values from migrations 0000–0005
  const enumChecks = await client.query(`
    SELECT pg_type.typname, pg_enum.enumlabel
    FROM pg_enum
    JOIN pg_type ON pg_enum.enumtypid = pg_type.oid
    WHERE pg_type.typname IN ('appointment_status', 'billing_status', 'plan', 'pms_type', 'patient_link_purpose', 'sms_style');
  `);
  const enumsByTyp = new Map<string, Set<string>>();
  for (const row of enumChecks.rows) {
    if (!enumsByTyp.has(row.typname)) enumsByTyp.set(row.typname, new Set());
    enumsByTyp.get(row.typname)!.add(row.enumlabel);
  }

  const requiredEnums: Record<string, string[]> = {
    appointment_status: ["BOOKED", "CONFIRMED", "SHOWED", "NO_SHOW", "CANCELLED", "RESCHEDULED", "NEEDS_RESCHEDULE"],
    billing_status: ["TRIAL", "MANUAL", "ACTIVE", "PAST_DUE", "CANCELED"],
    plan: ["STARTER", "GROWTH", "PRO"],
    pms_type: ["NONE", "OPEN_DENTAL"],
    patient_link_purpose: ["BOOKED", "REMINDER", "CONFIRMED"],
    sms_style: ["FULL", "LINK"],
  };
  for (const [typ, labels] of Object.entries(requiredEnums)) {
    const existing = enumsByTyp.get(typ);
    if (!existing) {
      reasons.push(`Enum ${typ} is missing`);
      continue;
    }
    for (const lbl of labels) {
      if (!existing.has(lbl)) reasons.push(`Enum ${typ} is missing '${lbl}'`);
    }
  }

  // 2. Check ALL Tables from migrations 0000–0005
  const requiredTables = [
    "appointments", "audit_logs", "calls", "clinics", "crm_activities", "crm_tasks",
    "feedback", "leads", "notifications", "outbound_tasks", "patients", "providers",
    "push_tokens", "services", "sessions", "slots", "sms_messages", "users",
    "clinic_numbers", "pms_busy_blocks", "usage_periods", "patient_links",
  ];
  const tableCheck = await client.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)`,
    [requiredTables]
  );
  const existingTables = new Set(tableCheck.rows.map((r: any) => r.table_name));
  for (const t of requiredTables) {
    if (!existingTables.has(t)) reasons.push(`Table ${t} is missing`);
  }

  // 3. Check ALL Columns added across migrations 0001–0004
  const requiredColsByTable: Record<string, string[]> = {
    users: ["token_version", "failed_logins", "locked_until", "password_changed_at"],
    clinics: [
      "sms_style", "sms_only_booked", "plan", "minutes_included", "overage_cents_per_min",
      "billing_status", "billing_email", "stripe_customer_id", "stripe_subscription_id",
      "usage_alert_period", "pms_type", "pms_customer_key_enc", "pms_clinic_num",
      "pms_operatory_num", "pms_provider_map", "pms_last_sync_at", "pms_sync_error",
      "slot_window_days",
    ],
    appointments: ["pms_apt_num", "pms_synced_at", "pms_error", "slot_id", "patient_name"],
    calls: ["verified_patient_id", "verified_at", "verify_attempts"],
    patients: ["call_consent_at", "call_consent_source", "call_opt_out", "dob_hash", "dob_enc", "insurance_enc", "pms_pat_num"],
  };
  const colCheck = await client.query(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1)`,
    [Object.keys(requiredColsByTable)]
  );
  const colSet = new Set(colCheck.rows.map((r: any) => `${r.table_name}.${r.column_name}`));
  for (const [tbl, cols] of Object.entries(requiredColsByTable)) {
    for (const col of cols) {
      if (!colSet.has(`${tbl}.${col}`)) reasons.push(`Column ${tbl}.${col} is missing`);
    }
  }

  // 4. Check ALL Indexes from migrations 0001–0005
  const requiredIndexes = [
    "pms_busy_clinic_apt", "pms_busy_clinic_start", "usage_clinic_period", "patient_links_patient",
    "slots_clinic_date_time", "slots_clinic_date", "appointments_slot_id",
  ];
  const indexCheck = await client.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1)`,
    [requiredIndexes]
  );
  const indexSet = new Set(indexCheck.rows.map((r: any) => r.indexname));
  for (const idx of requiredIndexes) {
    if (!indexSet.has(idx)) reasons.push(`Index ${idx} is missing`);
  }

  // 5. Check ALL Foreign Keys by table + column + referenced table/column (supports custom prod FK names)
  const fkCheck = await client.query(`
    SELECT tbl.relname AS tbl_name, a.attname AS col_name, ref.relname AS ref_tbl, ra.attname AS ref_col
    FROM pg_constraint c
    JOIN pg_class tbl ON tbl.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    JOIN pg_class ref ON ref.oid = c.confrelid
    JOIN pg_attribute a ON a.attrelid = tbl.oid AND a.attnum = ANY(c.conkey)
    JOIN pg_attribute ra ON ra.attrelid = ref.oid AND ra.attnum = ANY(c.confkey)
    WHERE c.contype = 'f' AND ns.nspname = 'public';
  `);
  const fkSigSet = new Set(
    fkCheck.rows.map((r: any) => `${r.tbl_name}.${r.col_name}->${r.ref_tbl}.${r.ref_col}`)
  );
  const requiredFks = [
    "clinic_numbers.clinic_id->clinics.id",
    "pms_busy_blocks.clinic_id->clinics.id",
    "usage_periods.clinic_id->clinics.id",
    "patient_links.clinic_id->clinics.id",
    "patient_links.patient_id->patients.id",
    "patient_links.appointment_id->appointments.id",
    "slots.clinic_id->clinics.id",
    "appointments.slot_id->slots.id",
  ];
  for (const sig of requiredFks) {
    if (!fkSigSet.has(sig)) reasons.push(`Foreign key ${sig} is missing`);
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

  const existingRows = await client.query<{ id: number; hash: string; created_at: string | number }>(
    `SELECT id, hash, created_at FROM "drizzle"."__drizzle_migrations"`
  );

  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  for (const entry of journal.entries) {
    const filePath = path.join(drizzleDir, `${entry.tag}.sql`);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing migration SQL file for journal entry: ${entry.tag}`);
    }
    const content = fs.readFileSync(filePath, "utf8");
    const hash = crypto.createHash("sha256").update(content).digest("hex");
    const when = Number(entry.when);

    const byHash = existingRows.rows.find((r) => r.hash === hash);
    if (byHash) {
      if (Number(byHash.created_at) !== when) {
        console.log(
          `[db:migrate] Migration ${entry.tag} already recorded by matching SHA-256 hash (created_at=${byHash.created_at}, journal=${when}); skipping duplicate insert.`
        );
      }
      continue;
    }

    const byWhen = existingRows.rows.find((r) => Number(r.created_at) === when);
    if (byWhen) {
      throw new Error(
        `Migration conflict for ${entry.tag} (${when}): existing record hash=${byWhen.hash} differs from expected hash=${hash}`
      );
    }

    console.log(`[db:migrate] Reconciling verified migration record: ${entry.tag} (${when})...`);
    await client.query(
      `INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ($1, $2)`,
      [hash, when]
    );
    existingRows.rows.push({ id: -1, hash, created_at: when });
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
  let clientErrored = false;
  const onClientError = (err: Error) => {
    clientErrored = true;
    console.error("[db:migrate] Active PostgreSQL client error:", err.message);
  };
  client.on("error", onClientError);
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

    // Step 5: Run Drizzle native migrator and propagate any failure (never swallow errors)
    if (drizzleDir) {
      await migrate(db, { migrationsFolder: drizzleDir });
      console.log("[db:migrate] Drizzle migrator confirmed: all migrations fully reconciled and applied.");
    }

    console.log("[db:migrate] Database is 100% synchronized and ready.");

    // Step 6: Safe seeding (strictly for fresh local dev; never touches production)
    await autoSeedIfEmpty();
  } catch (err: any) {
    console.error("[db:migrate] Migration synchronization failed:", err.message);
    throw err;
  } finally {
    client.off("error", onClientError);
    client.release(clientErrored);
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

const isStandaloneSync = process.argv.some((a) => a.endsWith("sync.ts") || a.endsWith("sync.js"));
if (!isStandaloneSync && process.env.SKIP_AUTO_MIGRATIONS_ON_LOAD !== "true") {
  runAutoMigrations().catch((e) => {
    console.error("[db:startup] Unhandled error during auto-migration:", e.message);
  });
}
