CREATE TABLE "job_runs" (
	"name" text PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reminder_claim_id" text;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reminder_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reminder_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reminder_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reminder_skipped_reason" text;--> statement-breakpoint
ALTER TABLE "sms_messages" ADD COLUMN "appointment_id" text;--> statement-breakpoint
ALTER TABLE "sms_messages" ADD CONSTRAINT "sms_messages_appointment_id_appointments_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("id") ON DELETE no action ON UPDATE no action;

--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sms_messages_provider_id_uq" ON "sms_messages" ("provider_message_id", "direction") WHERE "provider_message_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sms_messages_reminder_appt_uq" ON "sms_messages" ("appointment_id", "purpose") WHERE "purpose" = 'REMINDER' AND "status" <> 'failed';
