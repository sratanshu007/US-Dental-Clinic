ALTER TYPE "public"."call_purpose" ADD VALUE 'RECALL';--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "recall_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "recall_months" integer DEFAULT 6 NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "recall_daily_limit" integer DEFAULT 25 NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "spanish_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "razorpay_subscription_id" text;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "setup_progress" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "setup_completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "clinics" ADD COLUMN "ten_dlc_info" jsonb;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "last_visit_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "patients" ADD COLUMN "recall_last_at" timestamp with time zone;