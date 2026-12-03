ALTER TABLE "assistant_runs" ADD COLUMN "prompt" text;--> statement-breakpoint
ALTER TABLE "assistant_runs" ADD COLUMN "steps" jsonb;