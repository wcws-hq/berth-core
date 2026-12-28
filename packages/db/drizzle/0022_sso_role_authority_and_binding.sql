ALTER TABLE "sso_provider" ADD COLUMN "roles_set_by" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "sso_organization_id" text;--> statement-breakpoint
UPDATE "sso_provider" SET "roles_set_by" = "created_by" WHERE "created_by" IS NOT NULL;--> statement-breakpoint
UPDATE "user" SET "sso_organization_id" = "a"."organization_id" FROM "audit_log" "a" WHERE "a"."action" = 'auth.sso_provisioned' AND "a"."resource_id" = "user"."id" AND "a"."organization_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "sso_provider" ADD CONSTRAINT "sso_provider_roles_set_by_user_id_fk" FOREIGN KEY ("roles_set_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;