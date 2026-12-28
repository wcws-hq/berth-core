import type { Keyring } from "@wcws/crypto";
import { type Database, notificationChannel, notificationDelivery } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, eq } from "drizzle-orm";
import { getOrgPolicy } from "../settings/service";
import { joinSettings } from "./channels";
import { redact, type SendOutcome, sendNotification } from "./providers";

const log = getLogger("notification");

export type DeliveryRow = typeof notificationDelivery.$inferSelect;
export type ChannelRow = typeof notificationChannel.$inferSelect;

export type RetryPolicy = {
	/** Attempts including the first one; the delivery is `failed` after the last. */
	maxAttempts: number;
	baseBackoffMs: number;
	maxBackoffMs: number;
	/** 0..1 added on top of the backoff so many failing deliveries do not retry in lockstep. */
	jitter: number;
};

export const DEFAULT_RETRY: RetryPolicy = {
	maxAttempts: 6,
	baseBackoffMs: 30_000,
	maxBackoffMs: 15 * 60_000,
	jitter: 0.2,
};

export const channelSecretAad = (id: string): string => `notification_channel.secret:${id}`;

/** Delay before attempt number `attempt + 1`: exponential from the base, capped, with jitter. */
export function backoffMs(attempt: number, policy: RetryPolicy, random: () => number): number {
	const exp = Math.min(policy.baseBackoffMs * 2 ** Math.max(0, attempt - 1), policy.maxBackoffMs);
	return Math.round(exp * (1 + policy.jitter * random()));
}

export type DeliveryDeps = { db: Database; keyring: Keyring };

type Send = typeof sendNotification;

/**
 * One attempt at a delivery: decrypt the channel, send, and record the outcome on the row. A retryable failure
 * leaves the row `pending` with the next attempt time; otherwise it ends `succeeded` or `failed`.
 * Never throws; whatever goes wrong ends up in `last_error`, scrubbed.
 */
export async function attemptDelivery(
	deps: DeliveryDeps,
	row: DeliveryRow,
	opts: { now: Date; retry: RetryPolicy; random: () => number; send?: Send },
): Promise<DeliveryRow["status"]> {
	const send = opts.send ?? sendNotification;
	const attempts = row.attempts + 1;
	const finish = async (
		status: DeliveryRow["status"],
		patch: Partial<DeliveryRow>,
	): Promise<DeliveryRow["status"]> => {
		await deps.db
			.update(notificationDelivery)
			.set({ ...patch, status, attempts, lastAttemptAt: opts.now, lockedAt: null })
			.where(
				and(
					eq(notificationDelivery.id, row.id),
					eq(notificationDelivery.organizationId, row.organizationId),
				),
			);
		return status;
	};
	const giveUp = (error: string) => finish("failed", { lastError: error });

	const channel = (
		await deps.db
			.select()
			.from(notificationChannel)
			.where(
				and(
					eq(notificationChannel.id, row.channelId),
					eq(notificationChannel.organizationId, row.organizationId),
				),
			)
			.limit(1)
	)[0];
	if (!channel) return giveUp("The channel no longer exists.");
	if (!channel.enabled && !row.isTest) return giveUp("The channel is disabled.");

	let outcome: SendOutcome;
	try {
		const raw: unknown = JSON.parse(
			deps.keyring.decrypt(channel.secret, channelSecretAad(channel.id)),
		);
		const secret = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
		const settings = joinSettings(channel.kind, channel.config, secret);
		const policy = await getOrgPolicy(deps.db, row.organizationId);
		const boundHost = typeof channel.config.boundHost === "string" ? channel.config.boundHost : "";
		outcome = await send({
			settings,
			boundHost,
			allowPrivate: policy.allowPrivateNotificationTargets,
			message: row.message,
			event: row.event,
			deliveryId: row.id,
			now: opts.now,
		});
	} catch (err) {
		log.error(
			{ err: redact(err instanceof Error ? err.message : String(err), []), deliveryId: row.id },
			"preparing a notification failed",
		);
		return giveUp("The stored credentials of this channel could not be read.");
	}

	if (outcome.ok) {
		return finish("succeeded", { lastError: null, deliveredAt: opts.now });
	}
	if (!outcome.retryable || attempts >= opts.retry.maxAttempts) return giveUp(outcome.error);
	const wait = Math.max(backoffMs(attempts, opts.retry, opts.random), outcome.retryAfterMs ?? 0);
	return finish("pending", {
		lastError: outcome.error,
		nextAttemptAt: new Date(opts.now.getTime() + wait),
	});
}
