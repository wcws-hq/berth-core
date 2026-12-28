ALTER TABLE "organization" ADD COLUMN "is_operator" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "organization" SET "is_operator" = true WHERE "id" = (SELECT "id" FROM "organization" ORDER BY "created_at" ASC, "id" ASC LIMIT 1);--> statement-breakpoint
CREATE UNIQUE INDEX "organization_operator_uq" ON "organization" USING btree ("is_operator") WHERE is_operator;