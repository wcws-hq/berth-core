CREATE TABLE "service_image_scan" (
	"service_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"image" text NOT NULL,
	"status" text NOT NULL,
	"counts" jsonb,
	"fixable" jsonb,
	"findings" jsonb,
	"db_updated_at" timestamp with time zone,
	"message" text,
	"stale" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "service_image_scan_status_chk" CHECK (status in ('running', 'clean', 'found', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "service_image_scan" ADD CONSTRAINT "service_image_scan_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_image_scan" ADD CONSTRAINT "service_image_scan_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_image_scan_org_idx" ON "service_image_scan" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "service_image_scan_finished_idx" ON "service_image_scan" USING btree ("finished_at");