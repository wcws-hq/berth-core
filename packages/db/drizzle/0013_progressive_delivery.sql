ALTER TABLE "deployment" ADD COLUMN "canary" jsonb;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "variant" text;--> statement-breakpoint
ALTER TABLE "request_log" ADD COLUMN "revision" text;--> statement-breakpoint
ALTER TABLE "request_log" ADD CONSTRAINT "request_log_variant_chk" CHECK ("request_log"."variant" is null or "request_log"."variant" in ('stable', 'canary'));