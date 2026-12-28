CREATE TABLE "github_app" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"app_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"client_id" text NOT NULL,
	"html_url" text NOT NULL,
	"private_key" text NOT NULL,
	"client_secret" text NOT NULL,
	"webhook_secret" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "git_provider" ALTER COLUMN "token" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "git_provider" ADD COLUMN "github_app_id" text;--> statement-breakpoint
ALTER TABLE "git_provider" ADD COLUMN "installation_id" text;--> statement-breakpoint
ALTER TABLE "github_app" ADD CONSTRAINT "github_app_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_app" ADD CONSTRAINT "github_app_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "github_app_org_app_uq" ON "github_app" USING btree ("organization_id","app_id");--> statement-breakpoint
ALTER TABLE "git_provider" ADD CONSTRAINT "git_provider_github_app_id_github_app_id_fk" FOREIGN KEY ("github_app_id") REFERENCES "public"."github_app"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "git_provider_app_installation_uq" ON "git_provider" USING btree ("github_app_id","installation_id") WHERE github_app_id is not null;--> statement-breakpoint
ALTER TABLE "git_provider" ADD CONSTRAINT "git_provider_auth_chk" CHECK ((token is not null and github_app_id is null and installation_id is null) or (token is null and github_app_id is not null and installation_id is not null));