ALTER TYPE "public"."pms_type" ADD VALUE 'NEXHEALTH';--> statement-breakpoint
CREATE TABLE "integration_tokens" (
	"key" text PRIMARY KEY NOT NULL,
	"token_enc" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pms_call_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"clinic_id" text,
	"provider" text DEFAULT 'NEXHEALTH' NOT NULL,
	"kind" text NOT NULL,
	"endpoint" text NOT NULL,
	"status_code" integer,
	"latency_ms" integer,
	"ok" boolean DEFAULT true NOT NULL,
	"cost_cents" integer DEFAULT 10 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pms_webhook_events" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text DEFAULT 'NEXHEALTH' NOT NULL,
	"event_key" text NOT NULL,
	"event_name" text NOT NULL,
	"subdomain" text,
	"external_id" text,
	"payload_json" jsonb NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "pms_webhook_events_event_key_unique" UNIQUE("event_key")
);
--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "pms_appointment_id" text;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "pms_foreign_id" text;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "pms_sync_status" text;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "confirmation_sms_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "pms_slot_lookups" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "pms_subdomain" text;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "pms_location_id" text;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "pms_operatory_id" text;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "pms_sync_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "pms_service_map" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "pms_webhook_subscribed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "pms_master_cache_json" jsonb;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "pms_patient_id" text;--> statement-breakpoint
ALTER TABLE "pms_call_logs" ADD CONSTRAINT "pms_call_logs_clinic_id_clinics_id_fk" FOREIGN KEY ("clinic_id") REFERENCES "public"."clinics"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pms_call_logs_clinic_created" ON "pms_call_logs" USING btree ("clinic_id","created_at");--> statement-breakpoint
CREATE INDEX "pms_webhook_status_created" ON "pms_webhook_events" USING btree ("status","created_at");