CREATE TABLE "service_log_clear" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" text NOT NULL,
	"container_id" text,
	"cleared_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_by" text
);
--> statement-breakpoint
ALTER TABLE "service_log_clear" ADD CONSTRAINT "service_log_clear_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_log_clear" ADD CONSTRAINT "service_log_clear_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_log_clear" ADD CONSTRAINT "service_log_clear_cleared_by_user_id_fk" FOREIGN KEY ("cleared_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "service_log_clear_target_uq" ON "service_log_clear" USING btree ("organization_id","service_id",coalesce("container_id", ''));--> statement-breakpoint
CREATE INDEX "service_log_clear_service_idx" ON "service_log_clear" USING btree ("service_id");