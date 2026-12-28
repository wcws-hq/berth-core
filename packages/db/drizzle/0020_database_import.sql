CREATE TABLE "database_import" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"stage" text DEFAULT 'starting' NOT NULL,
	"source_engine" text NOT NULL,
	"source_version" text NOT NULL,
	"source_host" text NOT NULL,
	"source_port" integer NOT NULL,
	"source_database" text NOT NULL,
	"options" jsonb NOT NULL,
	"safety_backup" jsonb,
	"verification" jsonb,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"created_by" text,
	CONSTRAINT "database_import_status_chk" CHECK (status in ('running', 'succeeded', 'failed', 'canceled')),
	CONSTRAINT "database_import_stage_chk" CHECK (stage in ('starting', 'backup', 'wipe', 'import', 'verify', 'done'))
);
--> statement-breakpoint
CREATE TABLE "database_import_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"import_id" text NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	"line" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "database_import" ADD CONSTRAINT "database_import_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_import" ADD CONSTRAINT "database_import_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_import" ADD CONSTRAINT "database_import_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_import_log" ADD CONSTRAINT "database_import_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_import_log" ADD CONSTRAINT "database_import_log_import_id_database_import_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."database_import"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "database_import_service_started_idx" ON "database_import" USING btree ("service_id","started_at");--> statement-breakpoint
CREATE INDEX "database_import_org_idx" ON "database_import" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "database_import_one_running_per_database" ON "database_import" USING btree ("service_id") WHERE status = 'running';--> statement-breakpoint
CREATE INDEX "database_import_log_import_idx" ON "database_import_log" USING btree ("import_id","id");--> statement-breakpoint
CREATE INDEX "database_import_log_ts_idx" ON "database_import_log" USING btree ("ts");