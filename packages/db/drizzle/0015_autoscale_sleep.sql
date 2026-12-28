CREATE TABLE "autoscale_decision" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"service_id" text NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	"trigger" text NOT NULL,
	"action" text NOT NULL,
	"from_replicas" integer NOT NULL,
	"to_replicas" integer NOT NULL,
	"reason" text NOT NULL,
	"signals" jsonb,
	CONSTRAINT "autoscale_decision_trigger_chk" CHECK (trigger in ('auto', 'manual', 'waker', 'deploy')),
	CONSTRAINT "autoscale_decision_action_chk" CHECK (action in ('scale_up', 'scale_down', 'sleep', 'wake', 'reset', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "autoscale_state" (
	"service_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"state" text DEFAULT 'awake' NOT NULL,
	"current_replicas" integer DEFAULT 1 NOT NULL,
	"spec_replicas" integer DEFAULT 1 NOT NULL,
	"last_scale_up_at" timestamp with time zone,
	"last_scale_down_at" timestamp with time zone,
	"asleep_since" timestamp with time zone,
	"retry_after" timestamp with time zone,
	"hold_until" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "autoscale_state_state_chk" CHECK (state in ('awake', 'asleep')),
	CONSTRAINT "autoscale_state_replicas_chk" CHECK ("autoscale_state"."current_replicas" >= 0 and "autoscale_state"."spec_replicas" >= 0)
);
--> statement-breakpoint
ALTER TABLE "autoscale_decision" ADD CONSTRAINT "autoscale_decision_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autoscale_decision" ADD CONSTRAINT "autoscale_decision_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autoscale_state" ADD CONSTRAINT "autoscale_state_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autoscale_state" ADD CONSTRAINT "autoscale_state_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "autoscale_decision_service_ts_idx" ON "autoscale_decision" USING btree ("service_id","ts");--> statement-breakpoint
CREATE INDEX "autoscale_decision_org_ts_idx" ON "autoscale_decision" USING btree ("organization_id","ts");--> statement-breakpoint
CREATE INDEX "autoscale_state_org_idx" ON "autoscale_state" USING btree ("organization_id");