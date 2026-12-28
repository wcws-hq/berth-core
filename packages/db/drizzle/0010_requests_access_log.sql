CREATE TABLE "request_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"node_id" text NOT NULL,
	"service_id" text,
	"ts" timestamp with time zone NOT NULL,
	"host" text NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"status" integer NOT NULL,
	"duration_ms" real NOT NULL,
	"bytes" bigint NOT NULL,
	"client_ip" text NOT NULL,
	"router" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_minute" (
	"organization_id" text NOT NULL,
	"service_id" text NOT NULL,
	"minute" timestamp with time zone NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"status_2xx" integer DEFAULT 0 NOT NULL,
	"status_3xx" integer DEFAULT 0 NOT NULL,
	"status_4xx" integer DEFAULT 0 NOT NULL,
	"status_5xx" integer DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"duration_sum_ms" bigint DEFAULT 0 NOT NULL,
	"latency_hist" integer[] NOT NULL,
	CONSTRAINT "request_minute_service_id_minute_pk" PRIMARY KEY("service_id","minute")
);
--> statement-breakpoint
ALTER TABLE "request_log" ADD CONSTRAINT "request_log_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_log" ADD CONSTRAINT "request_log_node_id_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_log" ADD CONSTRAINT "request_log_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_minute" ADD CONSTRAINT "request_minute_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_minute" ADD CONSTRAINT "request_minute_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "request_log_org_ts_idx" ON "request_log" USING btree ("organization_id","ts","id");--> statement-breakpoint
CREATE INDEX "request_log_service_ts_idx" ON "request_log" USING btree ("service_id","ts");--> statement-breakpoint
CREATE INDEX "request_log_node_idx" ON "request_log" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "request_minute_org_minute_idx" ON "request_minute" USING btree ("organization_id","minute");