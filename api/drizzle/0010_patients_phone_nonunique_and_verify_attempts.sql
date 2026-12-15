CREATE TABLE "verify_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"clinic_id" text NOT NULL,
	"phone_hash" text NOT NULL,
	"patient_id" text,
	"call_id" text,
	"ok" boolean NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX IF EXISTS "patients_clinic_phone";--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "guarantor_id" text;--> statement-breakpoint
ALTER TABLE "verify_attempts" ADD CONSTRAINT "verify_attempts_clinic_id_clinics_id_fk" FOREIGN KEY ("clinic_id") REFERENCES "public"."clinics"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify_attempts" ADD CONSTRAINT "verify_attempts_patient_id_patients_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."patients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verify_attempts" ADD CONSTRAINT "verify_attempts_call_id_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."calls"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verify_attempts_phone_at" ON "verify_attempts" USING btree ("clinic_id","phone_hash","at");--> statement-breakpoint
CREATE INDEX "verify_attempts_patient_at" ON "verify_attempts" USING btree ("patient_id","at");--> statement-breakpoint
CREATE INDEX "patients_clinic_phone_idx" ON "patients" USING btree ("clinic_id","phone");