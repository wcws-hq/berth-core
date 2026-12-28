CREATE TABLE "service_image_check" (
	"service_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"image" text NOT NULL,
	"status" text NOT NULL,
	"release_notes_url" text,
	"message" text,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "service_image_check_status_chk" CHECK (status in ('current', 'available', 'unknown', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "service_image_check" ADD CONSTRAINT "service_image_check_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_image_check" ADD CONSTRAINT "service_image_check_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_image_check_org_idx" ON "service_image_check" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "service_image_check_checked_idx" ON "service_image_check" USING btree ("checked_at");