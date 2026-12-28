import { z } from "zod";

/** Everything a notification rule can subscribe to, in the order the UI lists them. */
export const NOTIFICATION_EVENTS = [
	"deployment.succeeded",
	"deployment.failed",
	"deployment.rolled_back",
	"canary.step",
	"canary.promoted",
	"canary.aborted",
	"autoscale.scaled",
	"autoscale.slept",
	"autoscale.woke",
	"backup.succeeded",
	"backup.failed",
	"restore.succeeded",
	"restore.failed",
	"node.offline",
	"node.online",
	"node.resource_threshold",
	"service.unhealthy",
	"schedule.failed",
	"certificate.expiring",
	"uptime.down",
	"uptime.up",
	"uptime.degraded",
	"uptime.cert_expiring",
	"cleanup.completed",
	"cleanup.failed",
	"update.available",
	"update.agent_failed",
] as const;
export const NotificationEventSchema = z.enum(NOTIFICATION_EVENTS);
export type NotificationEvent = z.infer<typeof NotificationEventSchema>;

export const NOTIFICATION_CHANNEL_KINDS = [
	"slack",
	"discord",
	"telegram",
	"teams",
	"email",
	"gotify",
	"ntfy",
	"webhook",
] as const;
export const NotificationChannelKindSchema = z.enum(NOTIFICATION_CHANNEL_KINDS);
export type NotificationChannelKind = z.infer<typeof NotificationChannelKindSchema>;

export const NOTIFICATION_DELIVERY_STATUSES = [
	"pending",
	"sending",
	"succeeded",
	"failed",
] as const;
export type NotificationDeliveryStatus = (typeof NOTIFICATION_DELIVERY_STATUSES)[number];

/** Header carrying `sha256=<hex>` of the exact request body, signed with the channel's secret. */
export const WEBHOOK_SIGNATURE_HEADER = "x-wcws-signature";
export const WEBHOOK_TIMESTAMP_HEADER = "x-wcws-timestamp";
