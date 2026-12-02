ALTER TYPE "public"."appointment_status" ADD VALUE 'NEEDS_RESCHEDULE';--> statement-breakpoint
CREATE TABLE "slots" (
	"id" text PRIMARY KEY NOT NULL,
	"clinic_id" text NOT NULL,
	"slot_date" date NOT NULL,
	"start_time" time(0) NOT NULL,
	"capacity" integer DEFAULT 1 NOT NULL,
	"is_open" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slots_capacity_range" CHECK ("slots"."capacity" >= 1 AND "slots"."capacity" <= 20)
);
--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "slot_id" text;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "slot_window_days" integer DEFAULT 7 NOT NULL;--> statement-breakpoint
ALTER TABLE "slots" ADD CONSTRAINT "slots_clinic_id_clinics_id_fk" FOREIGN KEY ("clinic_id") REFERENCES "public"."clinics"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "slots_clinic_date_time" ON "slots" USING btree ("clinic_id","slot_date","start_time");--> statement-breakpoint
CREATE INDEX "slots_clinic_date" ON "slots" USING btree ("clinic_id","slot_date");--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_slot_id_slots_id_fk" FOREIGN KEY ("slot_id") REFERENCES "public"."slots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "appointments_slot_id" ON "appointments" USING btree ("slot_id");