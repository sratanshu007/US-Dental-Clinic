-- Rollback for 0005_slots_module
-- Removes slot links from appointments, slot_window_days from clinics, the slots table,
-- and the NEEDS_RESCHEDULE value from appointment_status.

DROP INDEX IF EXISTS "appointments_slot_id";--> statement-breakpoint
ALTER TABLE "appointments" DROP CONSTRAINT IF EXISTS "appointments_slot_id_slots_id_fk";--> statement-breakpoint
ALTER TABLE "appointments" DROP COLUMN IF EXISTS "slot_id";--> statement-breakpoint
ALTER TABLE "clinics" DROP COLUMN IF EXISTS "slot_window_days";--> statement-breakpoint
DROP TABLE IF EXISTS "slots";--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_enum e
    JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'appointment_status' AND e.enumlabel = 'NEEDS_RESCHEDULE'
  ) THEN
    UPDATE "appointments" SET "status" = 'CANCELLED' WHERE "status"::text = 'NEEDS_RESCHEDULE';
    CREATE TYPE "public"."appointment_status_old" AS ENUM('BOOKED', 'CONFIRMED', 'SHOWED', 'NO_SHOW', 'CANCELLED', 'RESCHEDULED');
    ALTER TABLE "appointments" ALTER COLUMN "status" DROP DEFAULT;
    ALTER TABLE "appointments" ALTER COLUMN "status" TYPE "public"."appointment_status_old" USING "status"::text::"public"."appointment_status_old";
    ALTER TABLE "appointments" ALTER COLUMN "status" SET DEFAULT 'BOOKED';
    DROP TYPE "public"."appointment_status";
    ALTER TYPE "public"."appointment_status_old" RENAME TO "appointment_status";
  END IF;
END $$;
