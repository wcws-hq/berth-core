CREATE TABLE "status_page" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"published" boolean DEFAULT false NOT NULL,
	"hide_latency" boolean DEFAULT false NOT NULL,
	"history_days" integer DEFAULT 30 NOT NULL,
	"groups" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "status_page_slug_chk" CHECK ("status_page"."slug" = lower("status_page"."slug")),
	CONSTRAINT "status_page_history_chk" CHECK ("status_page"."history_days" between 1 and 90)
);
--> statement-breakpoint
CREATE TABLE "uptime_check" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" text,
	"node_id" text,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"vantage" text DEFAULT 'control-plane' NOT NULL,
	"config" jsonb NOT NULL,
	"interval_sec" integer DEFAULT 60 NOT NULL,
	"timeout_sec" integer DEFAULT 10 NOT NULL,
	"retries" integer DEFAULT 2 NOT NULL,
	"latency_threshold_ms" integer,
	"tls_warn_days" integer DEFAULT 14 NOT NULL,
	"tls_critical_days" integer DEFAULT 3 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"state" text DEFAULT 'unknown' NOT NULL,
	"streaks" jsonb DEFAULT '{"fail":0,"ok":0,"slow":0,"fast":0}'::jsonb NOT NULL,
	"state_since" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"last_latency_ms" integer,
	"last_status_code" integer,
	"last_tls_days_left" integer,
	"last_error" text,
	"cert_notice" text,
	"next_run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uptime_check_type_chk" CHECK (type in ('http', 'tcp', 'tls-expiry')),
	CONSTRAINT "uptime_check_vantage_chk" CHECK (vantage in ('control-plane', 'node')),
	CONSTRAINT "uptime_check_state_chk" CHECK (state in ('unknown', 'up', 'degraded', 'down')),
	CONSTRAINT "uptime_check_interval_chk" CHECK ("uptime_check"."interval_sec" between 30 and 3600),
	CONSTRAINT "uptime_check_timeout_chk" CHECK ("uptime_check"."timeout_sec" between 1 and 30),
	CONSTRAINT "uptime_check_retries_chk" CHECK ("uptime_check"."retries" between 0 and 5)
);
--> statement-breakpoint
CREATE TABLE "uptime_hourly" (
	"check_id" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"total" integer NOT NULL,
	"failed" integer NOT NULL,
	"slow" integer NOT NULL,
	"maintenance" integer NOT NULL,
	"latency_p50_ms" integer DEFAULT 0 NOT NULL,
	"latency_p95_ms" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "uptime_hourly_check_id_hour_pk" PRIMARY KEY("check_id","hour")
);
--> statement-breakpoint
CREATE TABLE "uptime_incident" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'investigating' NOT NULL,
	"impact" text DEFAULT 'down' NOT NULL,
	"check_id" text,
	"title" text NOT NULL,
	"message" text,
	"check_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"cause" text,
	"updates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uptime_incident_kind_chk" CHECK (kind in ('auto', 'manual')),
	CONSTRAINT "uptime_incident_status_chk" CHECK (status in ('investigating', 'identified', 'monitoring', 'resolved')),
	CONSTRAINT "uptime_incident_impact_chk" CHECK (impact in ('degraded', 'down'))
);
--> statement-breakpoint
CREATE TABLE "uptime_maintenance" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"title" text NOT NULL,
	"message" text,
	"check_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uptime_maintenance_window_chk" CHECK ("uptime_maintenance"."ends_at" > "uptime_maintenance"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "uptime_result" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"check_id" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"ok" boolean NOT NULL,
	"slow" boolean DEFAULT false NOT NULL,
	"maintenance" boolean DEFAULT false NOT NULL,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"status_code" integer,
	"error" text,
	"tls_days_left" integer
);
--> statement-breakpoint
ALTER TABLE "status_page" ADD CONSTRAINT "status_page_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page" ADD CONSTRAINT "status_page_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_check" ADD CONSTRAINT "uptime_check_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_check" ADD CONSTRAINT "uptime_check_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_check" ADD CONSTRAINT "uptime_check_node_id_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."node"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_check" ADD CONSTRAINT "uptime_check_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_hourly" ADD CONSTRAINT "uptime_hourly_check_id_uptime_check_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."uptime_check"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_incident" ADD CONSTRAINT "uptime_incident_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_incident" ADD CONSTRAINT "uptime_incident_check_id_uptime_check_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."uptime_check"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_incident" ADD CONSTRAINT "uptime_incident_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_maintenance" ADD CONSTRAINT "uptime_maintenance_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_maintenance" ADD CONSTRAINT "uptime_maintenance_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uptime_result" ADD CONSTRAINT "uptime_result_check_id_uptime_check_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."uptime_check"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "status_page_slug_uq" ON "status_page" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "status_page_org_idx" ON "status_page" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uptime_check_org_name_uq" ON "uptime_check" USING btree ("organization_id","name");--> statement-breakpoint
CREATE INDEX "uptime_check_due_idx" ON "uptime_check" USING btree ("enabled","next_run_at");--> statement-breakpoint
CREATE INDEX "uptime_check_service_idx" ON "uptime_check" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "uptime_check_node_idx" ON "uptime_check" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "uptime_hourly_hour_idx" ON "uptime_hourly" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "uptime_incident_org_started_idx" ON "uptime_incident" USING btree ("organization_id","started_at");--> statement-breakpoint
CREATE INDEX "uptime_incident_check_ids_idx" ON "uptime_incident" USING gin ("check_ids");--> statement-breakpoint
CREATE UNIQUE INDEX "uptime_incident_open_auto_uq" ON "uptime_incident" USING btree ("check_id") WHERE kind = 'auto' and resolved_at is null;--> statement-breakpoint
CREATE INDEX "uptime_maintenance_org_starts_idx" ON "uptime_maintenance" USING btree ("organization_id","starts_at");--> statement-breakpoint
CREATE INDEX "uptime_maintenance_ends_idx" ON "uptime_maintenance" USING btree ("ends_at");--> statement-breakpoint
CREATE INDEX "uptime_maintenance_check_ids_idx" ON "uptime_maintenance" USING gin ("check_ids");--> statement-breakpoint
CREATE INDEX "uptime_result_check_at_idx" ON "uptime_result" USING btree ("check_id","at");--> statement-breakpoint
CREATE INDEX "uptime_result_at_idx" ON "uptime_result" USING btree ("at");