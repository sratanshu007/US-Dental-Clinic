ALTER TABLE "calls" ADD COLUMN "quality_json" jsonb;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "recording_path" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "recording_seconds" integer;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "insurance_accepted" text;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "clinic_rules" text;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "google_review_url" text;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "record_calls" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "missed_call_text_back" boolean DEFAULT false NOT NULL;