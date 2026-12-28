CREATE TABLE "node_cleanup_run" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"node_id" text NOT NULL,
	"schedule_id" text,
	"status" text DEFAULT 'running' NOT NULL,
	"trigger" text DEFAULT 'schedule' NOT NULL,
	"targets" jsonb NOT NULL,
	"reclaimed_bytes" bigint,
	"summary" jsonb,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"created_by" text,
	CONSTRAINT "node_cleanup_run_status_chk" CHECK (status in ('running', 'succeeded', 'failed', 'skipped')),
	CONSTRAINT "node_cleanup_run_trigger_chk" CHECK (trigger in ('schedule', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "node_cleanup_schedule" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"node_id" text NOT NULL,
	"cron" text NOT NULL,
	"targets" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upload" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"format" text NOT NULL,
	"entries" integer NOT NULL,
	"filename" text,
	"summary" jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "upload_format_chk" CHECK (format in ('zip', 'tar.gz')),
	CONSTRAINT "upload_size_chk" CHECK ("upload"."size_bytes" > 0)
);
--> statement-breakpoint
CREATE TABLE "upload_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"upload_id" text NOT NULL,
	"node_id" text NOT NULL,
	"deployment_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"downloads" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "backup_run" ADD COLUMN "kind" text DEFAULT 'database' NOT NULL;--> statement-breakpoint
ALTER TABLE "backup_run" ADD COLUMN "volume_name" text;--> statement-breakpoint
ALTER TABLE "backup_run" ADD COLUMN "sha256" text;--> statement-breakpoint
ALTER TABLE "backup_schedule" ADD COLUMN "kind" text DEFAULT 'database' NOT NULL;--> statement-breakpoint
ALTER TABLE "backup_schedule" ADD COLUMN "volume_name" text;--> statement-breakpoint
ALTER TABLE "node_cleanup_run" ADD CONSTRAINT "node_cleanup_run_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_cleanup_run" ADD CONSTRAINT "node_cleanup_run_node_id_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_cleanup_run" ADD CONSTRAINT "node_cleanup_run_schedule_id_node_cleanup_schedule_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."node_cleanup_schedule"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_cleanup_run" ADD CONSTRAINT "node_cleanup_run_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_cleanup_schedule" ADD CONSTRAINT "node_cleanup_schedule_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_cleanup_schedule" ADD CONSTRAINT "node_cleanup_schedule_node_id_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_cleanup_schedule" ADD CONSTRAINT "node_cleanup_schedule_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload" ADD CONSTRAINT "upload_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload" ADD CONSTRAINT "upload_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_grant" ADD CONSTRAINT "upload_grant_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_grant" ADD CONSTRAINT "upload_grant_upload_id_upload_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."upload"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upload_grant" ADD CONSTRAINT "upload_grant_node_id_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "node_cleanup_run_node_started_idx" ON "node_cleanup_run" USING btree ("node_id","started_at");--> statement-breakpoint
CREATE INDEX "node_cleanup_run_org_started_idx" ON "node_cleanup_run" USING btree ("organization_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "node_cleanup_schedule_node_uq" ON "node_cleanup_schedule" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "node_cleanup_schedule_org_idx" ON "node_cleanup_schedule" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "node_cleanup_schedule_due_idx" ON "node_cleanup_schedule" USING btree ("enabled","next_run_at");--> statement-breakpoint
CREATE INDEX "upload_org_created_idx" ON "upload" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "upload_sha_idx" ON "upload" USING btree ("sha256");--> statement-breakpoint
CREATE INDEX "upload_grant_upload_idx" ON "upload_grant" USING btree ("upload_id");--> statement-breakpoint
CREATE INDEX "upload_grant_expires_idx" ON "upload_grant" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "backup_run" ADD CONSTRAINT "backup_run_kind_chk" CHECK (kind in ('database', 'volume'));--> statement-breakpoint
ALTER TABLE "backup_run" ADD CONSTRAINT "backup_run_volume_chk" CHECK (("backup_run"."kind" = 'volume') = ("backup_run"."volume_name" is not null));--> statement-breakpoint
ALTER TABLE "backup_schedule" ADD CONSTRAINT "backup_schedule_kind_chk" CHECK (kind in ('database', 'volume'));--> statement-breakpoint
ALTER TABLE "backup_schedule" ADD CONSTRAINT "backup_schedule_volume_chk" CHECK (("backup_schedule"."kind" = 'volume') = ("backup_schedule"."volume_name" is not null));