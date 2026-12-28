CREATE INDEX "session_expires_idx" ON "session" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "verification_expires_idx" ON "verification" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "notification_delivery_created_idx" ON "notification_delivery" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "deployment_queue_idx" ON "deployment" USING btree ("status","queued_at");--> statement-breakpoint
CREATE INDEX "deployment_log_ts_idx" ON "deployment_log" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "metric_sample_ts_idx" ON "metric_sample" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "webhook_delivery_received_idx" ON "webhook_delivery" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "request_log_ts_idx" ON "request_log" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "request_minute_minute_idx" ON "request_minute" USING btree ("minute");