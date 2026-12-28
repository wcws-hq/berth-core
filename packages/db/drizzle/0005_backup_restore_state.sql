ALTER TABLE "backup_run" ADD COLUMN "restore_status" text;--> statement-breakpoint
ALTER TABLE "backup_run" ADD COLUMN "restore_error" text;--> statement-breakpoint
ALTER TABLE "backup_run" ADD COLUMN "restore_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "backup_run" ADD COLUMN "restore_finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "backup_run" ADD CONSTRAINT "backup_run_restore_status_chk" CHECK ("backup_run"."restore_status" is null or "backup_run"."restore_status" in ('running', 'succeeded', 'failed'));