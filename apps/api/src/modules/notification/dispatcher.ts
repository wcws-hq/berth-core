import {
	type Database,
	notificationChannel,
	notificationDelivery,
	notificationRule,
	type RuleScope,
} from "@wcws/db";
import { newId } from "@wcws/shared";
import { and, eq, gt } from "drizzle-orm";
import type { NotifiableEvent } from "../../events";
import { buildEventContext, type EventContext } from "./messages";

/** Both lists empty means every service; otherwise the service's project or the service itself must be listed. */
function scopeMatches(
	scope: RuleScope,
	subject: Pick<EventContext, "projectId" | "serviceId">,
): boolean {
	if (subject.serviceId === null) return true;
	if (scope.projectIds.length === 0 && scope.serviceIds.length === 0) return true;
	return (
		(subject.projectId !== null && scope.projectIds.includes(subject.projectId)) ||
		scope.serviceIds.includes(subject.serviceId)
	);
}

export type DispatcherDeps = {
	db: Database;
	baseUrl: string;
	now: () => Date;
	/** Called after deliveries were queued, so the worker can send them without waiting for its next tick. */
	onQueued: () => void;
};

/**
 * Turns an event into queued deliveries: finds the enabled rules of the organization that subscribe to it and
 * whose scope covers the service, sends to each channel at most once per event, and drops repeats of the same
 * event on the same channel inside the dedupe window.
 */
export class NotificationDispatcher {
	constructor(private readonly deps: DispatcherDeps) {}

	/** Returns how many deliveries were queued. */
	async route(event: NotifiableEvent): Promise<number> {
		const { db, now } = this.deps;
		const context = await buildEventContext(db, this.deps.baseUrl, event);
		if (!context) return 0;

		const rows = await db
			.select({ rule: notificationRule, channelId: notificationChannel.id })
			.from(notificationRule)
			.innerJoin(notificationChannel, eq(notificationChannel.id, notificationRule.channelId))
			.where(
				and(
					eq(notificationRule.organizationId, event.organizationId),
					eq(notificationRule.enabled, true),
					eq(notificationChannel.enabled, true),
				),
			);
		const matches = rows.filter(
			({ rule }) =>
				rule.events.includes(event.kind) &&
				(event.kind !== "node.resource_threshold" || rule.id === event.ruleId) &&
				scopeMatches(rule.scope, context),
		);

		const queuedFor = new Set<string>();
		for (const { rule, channelId } of matches) {
			if (queuedFor.has(channelId)) continue;
			queuedFor.add(channelId);
			if (await this.isRepeat(event.organizationId, channelId, context)) continue;
			await db.insert(notificationDelivery).values({
				id: newId("ndl"),
				organizationId: event.organizationId,
				channelId,
				ruleId: rule.id,
				event: event.kind,
				message: context.message,
				dedupeKey: context.dedupeKey,
				nextAttemptAt: now(),
				createdAt: now(),
			});
		}
		if (queuedFor.size > 0) this.deps.onQueued();
		return queuedFor.size;
	}

	private async isRepeat(
		organizationId: string,
		channelId: string,
		context: EventContext,
	): Promise<boolean> {
		if (context.dedupeKey === null || context.dedupeWindowMs <= 0) return false;
		const since = new Date(this.deps.now().getTime() - context.dedupeWindowMs);
		const hit = await this.deps.db
			.select({ id: notificationDelivery.id })
			.from(notificationDelivery)
			.where(
				and(
					eq(notificationDelivery.organizationId, organizationId),
					eq(notificationDelivery.channelId, channelId),
					eq(notificationDelivery.dedupeKey, context.dedupeKey),
					gt(notificationDelivery.createdAt, since),
				),
			)
			.limit(1);
		return hit.length > 0;
	}
}
