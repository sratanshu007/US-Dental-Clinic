CREATE TABLE "clinic_slots" (
	"id" text PRIMARY KEY NOT NULL,
	"clinic_id" text NOT NULL,
	"date" text NOT NULL,
	"time" text NOT NULL,
	"capacity" integer DEFAULT 2 NOT NULL,
	"is_open" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clinic_slots" ADD CONSTRAINT "clinic_slots_clinic_id_clinics_id_fk" FOREIGN KEY ("clinic_id") REFERENCES "public"."clinics"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "clinic_slots_clinic_date_time_idx" ON "clinic_slots" USING btree ("clinic_id","date","time");--> statement-breakpoint
CREATE INDEX "clinic_slots_clinic_date_idx" ON "clinic_slots" USING btree ("clinic_id","date");