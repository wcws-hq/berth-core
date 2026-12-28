CREATE TABLE "database_dump" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" text NOT NULL,
	"status" text DEFAULT 'uploading' NOT NULL,
	"token_hash" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"sha256" text,
	"format" text,
	"filename" text,
	"expires_at" timestamp with time zone NOT NULL,
	"grant_id" text,
	"grant_node_id" text,
	"grant_expires_at" timestamp with time zone,
	"grant_downloads" integer DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "database_dump_status_chk" CHECK (status in ('uploading', 'ready')),
	CONSTRAINT "database_dump_format_chk" CHECK (format is null or format in ('pg-custom', 'sql', 'sql-gz', 'mongo-archive', 'mongo-archive-gz')),
	CONSTRAINT "database_dump_ready_chk" CHECK ("database_dump"."status" <> 'ready' or ("database_dump"."sha256" is not null and "database_dump"."format" is not null and "database_dump"."size_bytes" > 0))
);
--> statement-breakpoint
ALTER TABLE "database_import" DROP CONSTRAINT "database_import_stage_chk";--> statement-breakpoint
ALTER TABLE "database_import" ALTER COLUMN "source_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "database_import" ALTER COLUMN "source_host" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "database_import" ALTER COLUMN "source_port" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "database_import" ALTER COLUMN "source_database" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "database_import" ADD COLUMN "source_dump" jsonb;--> statement-breakpoint
ALTER TABLE "database_dump" ADD CONSTRAINT "database_dump_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_dump" ADD CONSTRAINT "database_dump_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_dump" ADD CONSTRAINT "database_dump_grant_node_id_node_id_fk" FOREIGN KEY ("grant_node_id") REFERENCES "public"."node"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "database_dump" ADD CONSTRAINT "database_dump_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "database_dump_one_per_database" ON "database_dump" USING btree ("service_id");--> statement-breakpoint
CREATE UNIQUE INDEX "database_dump_grant_idx" ON "database_dump" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "database_dump_org_idx" ON "database_dump" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "database_dump_expires_idx" ON "database_dump" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "database_import" ADD CONSTRAINT "database_import_source_chk" CHECK (("database_import"."source_dump" is null and "database_import"."source_host" is not null and "database_import"."source_port" is not null and "database_import"."source_database" is not null and "database_import"."source_version" is not null) or ("database_import"."source_dump" is not null and "database_import"."source_host" is null and "database_import"."source_port" is null and "database_import"."source_database" is null and "database_import"."source_version" is null));--> statement-breakpoint
ALTER TABLE "database_import" ADD CONSTRAINT "database_import_stage_chk" CHECK (stage in ('starting', 'check', 'backup', 'wipe', 'import', 'verify', 'done'));