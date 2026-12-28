ALTER TABLE "git_provider" DROP CONSTRAINT "git_provider_kind_chk";--> statement-breakpoint
ALTER TABLE "service" ADD COLUMN "previews_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "git_provider" ADD CONSTRAINT "git_provider_kind_chk" CHECK (kind in ('github', 'gitlab', 'gitea', 'bitbucket', 'generic'));