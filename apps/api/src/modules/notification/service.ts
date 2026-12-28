import { TRPCError } from "@trpc/server";
import type { Keyring } from "@wcws/crypto";
import {
	type DeliveryMessage,
	notificationChannel,
	notificationDelivery,
	notificationRule,
	project,
	type RuleScope,
	type RuleThresholds,
	service,
	toEnvelope,
} from "@wcws/db";
import {
	AppError,
	type NotificationDeliveryStatus,
	NotificationEventSchema,
	newId,
} from "@wcws/shared";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { getOrgPolicy } from "../settings/service";
import {
	applyPatch,
	assertCredentialsStayBound,
	assertTargetAllowed,
	type ChannelPatch,
	ChannelPatchSchema,
	type ChannelSettings,
	ChannelSettingsSchema,
	joinSettings,
	publicSettings,
	splitSettings,
	targetHost,
} from "./channels";
import { attemptDelivery, type ChannelRow, channelSecretAad, DEFAULT_RETRY } from "./delivery";

const Id = z.string().min(1).max(64);
const Name = z.string().trim().min(1).max(64);

/* ------------------------------------------------------------------ inputs */

export const ChannelCreateInput = z.object({
	name: Name,
	enabled: z.boolean().default(true),
	settings: ChannelSettingsSchema,
});

export const ChannelUpdateInput = z.object({
	id: Id,
	name: Name.optional(),
	enabled: z.boolean().optional(),
	settings: ChannelPatchSchema.optional(),
});

const percent = z.number().int().min(1).max(100).nullable();
const ThresholdsInput = z.object({
	cpuPercent: percent,
	memoryPercent: percent,
	diskPercent: percent,
	minutes: z.number().int().min(1).max(1440),
});

const ScopeInput = z.object({
	projectIds: z.array(Id).max(100).default([]),
	serviceIds: z.array(Id).max(100).default([]),
});

const EventsInput = z
	.array(NotificationEventSchema)
	.min(1, "Pick at least one event.")
	.max(24)
	.transform((events) => [...new Set(events)]);

export const RuleCreateInput = z.object({
	channelId: Id,
	name: Name,
	events: EventsInput,
	scope: ScopeInput.default({ projectIds: [], serviceIds: [] }),
	thresholds: ThresholdsInput.nullable().default(null),
	enabled: z.boolean().default(true),
});

export const RuleUpdateInput = z.object({
	id: Id,
	name: Name.optional(),
	events: EventsInput.optional(),
	scope: ScopeInput.optional(),
	thresholds: ThresholdsInput.nullable().optional(),
	enabled: z.boolean().optional(),
});

export type ChannelCreateInput = z.infer<typeof ChannelCreateInput>;
export type ChannelUpdateInput = z.infer<typeof ChannelUpdateInput>;
export type RuleCreateInput = z.infer<typeof RuleCreateInput>;
export type RuleUpdateInput = z.infer<typeof RuleUpdateInput>;

/* -------------------------------------------------------------------- DTOs */

type RuleRow = typeof notificationRule.$inferSelect;
type DeliveryRow = typeof notificationDelivery.$inferSelect;

const toChannelDto = (
	row: ChannelRow,
	extra: { ruleCount: number; last: { status: NotificationDeliveryStatus; at: string } | null },
) => ({
	id: row.id,
	name: row.name,
	kind: row.kind,
	enabled: row.enabled,
	/** host:port the credentials are bound to. */
	host: typeof row.config.boundHost === "string" ? row.config.boundHost : "",
	settings: publicSettings(row.config),
	/** Names of the credentials that are stored (never their values). */
	credentials: Array.isArray(row.config.secretsSet)
		? row.config.secretsSet.filter((v): v is string => typeof v === "string")
		: [],
	ruleCount: extra.ruleCount,
	lastDelivery: extra.last,
	createdAt: iso(row.createdAt),
	updatedAt: iso(row.updatedAt),
});

const toRuleDto = (r: RuleRow) => ({
	id: r.id,
	channelId: r.channelId,
	name: r.name,
	events: r.events,
	scope: r.scope,
	thresholds: r.thresholds,
	enabled: r.enabled,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

const toDeliveryDto = (r: DeliveryRow, channelName: string | null) => ({
	id: r.id,
	channelId: r.channelId,
	channelName,
	event: r.event,
	title: r.message.title,
	status: r.status,
	attempts: r.attempts,
	/** Scrubbed text of the latest failure. */
	error: r.lastError,
	isTest: r.isTest,
	createdAt: iso(r.createdAt),
	lastAttemptAt: r.lastAttemptAt ? iso(r.lastAttemptAt) : null,
	nextAttemptAt: r.status === "pending" ? iso(r.nextAttemptAt) : null,
	deliveredAt: r.deliveredAt ? iso(r.deliveredAt) : null,
});

/* ---------------------------------------------------------------- helpers */

const seal = (keyring: Keyring, id: string, secret: Record<string, unknown>) =>
	toEnvelope(keyring.encrypt(JSON.stringify(secret), channelSecretAad(id)));

/** The channel's settings with credentials decrypted. Only for building a send; never returned to a client. */
function loadSettings(keyring: Keyring, row: ChannelRow): ChannelSettings {
	const raw: unknown = JSON.parse(keyring.decrypt(row.secret, channelSecretAad(row.id)));
	const secret = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	return joinSettings(row.kind, row.config, secret);
}

/** Field errors of a merged edit, reported under `settings.<field>` like input validation does. */
function settingsIssues(error: z.ZodError): TRPCError {
	const issues = error.issues.map((i) => ({ ...i, path: ["settings", ...i.path] }));
	return new TRPCError({
		code: "BAD_REQUEST",
		message: error.issues[0]?.message ?? "The settings are not valid.",
		cause: new z.ZodError(issues),
	});
}

async function assertScope(ctx: OrgContext, scope: RuleScope): Promise<void> {
	const check = async (ids: string[], what: string, owned: Promise<{ id: string }[]>) => {
		if (ids.length === 0) return;
		const have = new Set((await owned).map((r) => r.id));
		if (ids.some((id) => !have.has(id))) throw new AppError("NOT_FOUND", `${what} not found`);
	};
	await check(
		scope.projectIds,
		"Project",
		ctx.repo.query(project, { where: [inArray(project.id, scope.projectIds)] }),
	);
	await check(
		scope.serviceIds,
		"Service",
		ctx.repo.query(service, { where: [inArray(service.id, scope.serviceIds)] }),
	);
}

function checkThresholds(
	events: readonly string[],
	thresholds: RuleThresholds | null,
): RuleThresholds | null {
	if (!events.includes("node.resource_threshold")) return null;
	if (!thresholds)
		throw new AppError("BAD_REQUEST", "Set the limits for the resource threshold event.");
	if (
		thresholds.cpuPercent === null &&
		thresholds.memoryPercent === null &&
		thresholds.diskPercent === null
	) {
		throw new AppError("BAD_REQUEST", "Set at least one of the CPU, memory or disk limits.");
	}
	return thresholds;
}

/* ---------------------------------------------------------------- channels */

/** Channels with their rule count and latest delivery, read after the rows were written or fetched. */
async function decorateChannels(ctx: OrgContext, rows: ChannelRow[]) {
	if (rows.length === 0) return [];
	const ids = rows.map((r) => r.id);
	const [rules, deliveries] = await Promise.all([
		ctx.deps.db
			.select({ channelId: notificationRule.channelId, n: count() })
			.from(notificationRule)
			.where(
				and(
					eq(notificationRule.organizationId, ctx.org.orgId),
					inArray(notificationRule.channelId, ids),
				),
			)
			.groupBy(notificationRule.channelId),
		ctx.deps.db
			.selectDistinctOn([notificationDelivery.channelId], {
				channelId: notificationDelivery.channelId,
				status: notificationDelivery.status,
				at: notificationDelivery.createdAt,
			})
			.from(notificationDelivery)
			.where(
				and(
					eq(notificationDelivery.organizationId, ctx.org.orgId),
					inArray(notificationDelivery.channelId, ids),
				),
			)
			.orderBy(notificationDelivery.channelId, desc(notificationDelivery.createdAt)),
	]);
	const counts = new Map(rules.map((r) => [r.channelId, r.n]));
	const last = new Map(deliveries.map((d) => [d.channelId, d]));
	return rows.map((row) => {
		const d = last.get(row.id);
		return toChannelDto(row, {
			ruleCount: counts.get(row.id) ?? 0,
			last: d ? { status: d.status, at: iso(d.at) } : null,
		});
	});
}

async function decorateOne(ctx: OrgContext, row: ChannelRow) {
	return found((await decorateChannels(ctx, [row]))[0], "Channel");
}

export async function listChannels(ctx: OrgContext, input: PageInput) {
	const rows = await ctx.repo.query(notificationChannel, {
		where: [keysetBefore(notificationChannel.createdAt, notificationChannel.id, input.cursor)],
		orderBy: [desc(notificationChannel.createdAt), desc(notificationChannel.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	return { items: await decorateChannels(ctx, page.items), nextCursor: page.nextCursor };
}

export async function createChannel(ctx: OrgContext, input: ChannelCreateInput) {
	const policy = await getOrgPolicy(ctx.deps.db, ctx.org.orgId);
	assertTargetAllowed(input.settings, policy.allowPrivateNotificationTargets);
	const created = await ctx.withTx(async (tx, repo) => {
		const id = newId("nch");
		const { config, secret } = splitSettings(input.settings);
		const row = await repo.insert(notificationChannel, {
			id,
			name: input.name,
			kind: input.settings.kind,
			config,
			secret: seal(ctx.deps.keyring, id, secret),
			enabled: input.enabled,
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "notification.channel_create",
				resourceType: "notification_channel",
				resourceId: id,
				resourceName: row.name,
				metadata: { kind: row.kind, host: targetHost(input.settings) },
			},
			tx,
		);
		return row;
	});
	return decorateOne(ctx, created);
}

export async function updateChannel(ctx: OrgContext, input: ChannelUpdateInput) {
	const existing = found(
		await ctx.repo.selectOne(notificationChannel, eq(notificationChannel.id, input.id)),
		"Channel",
	);
	let next: ChannelSettings | null = null;
	if (input.settings) {
		const patch: ChannelPatch = input.settings;
		if (patch.kind !== existing.kind) {
			throw new AppError("BAD_REQUEST", "The type of a channel cannot be changed.");
		}
		const current = loadSettings(ctx.deps.keyring, existing);
		const merged = ChannelSettingsSchema.safeParse(applyPatch(current, patch));
		if (!merged.success) throw settingsIssues(merged.error);
		assertCredentialsStayBound(current, merged.data, patch);
		const policy = await getOrgPolicy(ctx.deps.db, ctx.org.orgId);
		assertTargetAllowed(merged.data, policy.allowPrivateNotificationTargets);
		next = merged.data;
	}
	const saved = await ctx.withTx(async (tx, repo) => {
		const split = next ? splitSettings(next) : null;
		const [row] = await repo.update(
			notificationChannel,
			{
				...(input.name !== undefined ? { name: input.name } : {}),
				...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
				...(split
					? { config: split.config, secret: seal(ctx.deps.keyring, existing.id, split.secret) }
					: {}),
				updatedAt: new Date(),
			},
			eq(notificationChannel.id, existing.id),
		);
		const updated = found(row, "Channel");
		await audit.record(
			ctx,
			{
				action: "notification.channel_update",
				resourceType: "notification_channel",
				resourceId: existing.id,
				resourceName: updated.name,
				metadata: {
					changed: [
						...(input.name !== undefined ? ["name"] : []),
						...(input.enabled !== undefined ? ["enabled"] : []),
						...(input.settings ? Object.keys(input.settings).filter((k) => k !== "kind") : []),
					],
					host: typeof updated.config.boundHost === "string" ? updated.config.boundHost : null,
				},
			},
			tx,
		);
		return updated;
	});
	return decorateOne(ctx, saved);
}

export async function deleteChannel(ctx: OrgContext, id: string) {
	return ctx.withTx(async (tx, repo) => {
		const [row] = await repo.remove(notificationChannel, eq(notificationChannel.id, id));
		const removed = found(row, "Channel");
		await audit.record(
			ctx,
			{
				action: "notification.channel_delete",
				resourceType: "notification_channel",
				resourceId: id,
				resourceName: removed.name,
				metadata: { kind: removed.kind },
			},
			tx,
		);
		return { ok: true as const };
	});
}

/**
 * Send a test message through the channel right now (one attempt, no retries) and record it in the history.
 * Works on disabled channels too, so a channel can be checked before it is turned on.
 */
export async function testChannel(ctx: OrgContext, id: string) {
	const channel = found(
		await ctx.repo.selectOne(notificationChannel, eq(notificationChannel.id, id)),
		"Channel",
	);
	const baseUrl = ctx.deps.config.baseUrl.replace(/\/+$/, "");
	const message: DeliveryMessage = {
		title: "Berth test notification",
		text: `This is a test from ${ctx.org.name}, sent by ${ctx.user.email}.\nIf you can read this, the channel "${channel.name}" works.`,
		link: `${baseUrl}/settings/notifications`,
		fields: { channel: channel.name, organization: ctx.org.name },
	};
	const deliveryId = newId("ndl");
	const row = await ctx.repo.insert(notificationDelivery, {
		id: deliveryId,
		channelId: channel.id,
		event: "test",
		message,
		status: "sending",
		isTest: true,
		lockedAt: new Date(),
	});
	await audit.record(ctx, {
		action: "notification.channel_test",
		resourceType: "notification_channel",
		resourceId: channel.id,
		resourceName: channel.name,
		metadata: { kind: channel.kind, deliveryId },
	});
	const status = await attemptDelivery(ctx.deps, row, {
		now: new Date(),
		retry: { ...DEFAULT_RETRY, maxAttempts: 1 },
		random: Math.random,
	});
	const after = found(
		await ctx.repo.selectOne(notificationDelivery, eq(notificationDelivery.id, deliveryId)),
		"Delivery",
	);
	return {
		ok: status === "succeeded",
		deliveryId,
		error: after.lastError,
	};
}

/* ------------------------------------------------------------------- rules */

export async function listRules(ctx: OrgContext, input: PageInput & { channelId?: string }) {
	const rows = await ctx.repo.query(notificationRule, {
		where: [
			input.channelId ? eq(notificationRule.channelId, input.channelId) : undefined,
			keysetBefore(notificationRule.createdAt, notificationRule.id, input.cursor),
		],
		orderBy: [desc(notificationRule.createdAt), desc(notificationRule.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	return { items: page.items.map(toRuleDto), nextCursor: page.nextCursor };
}

export async function createRule(ctx: OrgContext, input: RuleCreateInput) {
	const channel = found(
		await ctx.repo.selectOne(notificationChannel, eq(notificationChannel.id, input.channelId)),
		"Channel",
	);
	const thresholds = checkThresholds(input.events, input.thresholds);
	await assertScope(ctx, input.scope);
	return ctx.withTx(async (tx, repo) => {
		const row = await repo.insert(notificationRule, {
			id: newId("nrl"),
			channelId: channel.id,
			name: input.name,
			events: input.events,
			scope: input.scope,
			thresholds,
			enabled: input.enabled,
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "notification.rule_create",
				resourceType: "notification_rule",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { channelId: channel.id, events: input.events },
			},
			tx,
		);
		return toRuleDto(row);
	});
}

export async function updateRule(ctx: OrgContext, input: RuleUpdateInput) {
	const existing = found(
		await ctx.repo.selectOne(notificationRule, eq(notificationRule.id, input.id)),
		"Rule",
	);
	const events = input.events ?? existing.events;
	const thresholds = checkThresholds(
		events,
		input.thresholds === undefined ? existing.thresholds : input.thresholds,
	);
	if (input.scope) await assertScope(ctx, input.scope);
	return ctx.withTx(async (tx, repo) => {
		const [row] = await repo.update(
			notificationRule,
			{
				...(input.name !== undefined ? { name: input.name } : {}),
				events,
				...(input.scope ? { scope: input.scope } : {}),
				thresholds,
				...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
				updatedAt: new Date(),
			},
			eq(notificationRule.id, existing.id),
		);
		const updated = found(row, "Rule");
		await audit.record(
			ctx,
			{
				action: "notification.rule_update",
				resourceType: "notification_rule",
				resourceId: updated.id,
				resourceName: updated.name,
				metadata: { channelId: updated.channelId, events },
			},
			tx,
		);
		return toRuleDto(updated);
	});
}

export async function deleteRule(ctx: OrgContext, id: string) {
	return ctx.withTx(async (tx, repo) => {
		const [row] = await repo.remove(notificationRule, eq(notificationRule.id, id));
		const removed = found(row, "Rule");
		await audit.record(
			ctx,
			{
				action: "notification.rule_delete",
				resourceType: "notification_rule",
				resourceId: id,
				resourceName: removed.name,
				metadata: { channelId: removed.channelId },
			},
			tx,
		);
		return { ok: true as const };
	});
}

/* -------------------------------------------------------------- deliveries */

export async function listDeliveries(
	ctx: OrgContext,
	input: PageInput & { channelId?: string; status?: NotificationDeliveryStatus },
) {
	const rows = await ctx.repo.query(notificationDelivery, {
		where: [
			input.channelId ? eq(notificationDelivery.channelId, input.channelId) : undefined,
			input.status ? eq(notificationDelivery.status, input.status) : undefined,
			keysetBefore(notificationDelivery.createdAt, notificationDelivery.id, input.cursor),
		],
		orderBy: [desc(notificationDelivery.createdAt), desc(notificationDelivery.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	const channelIds = [...new Set(page.items.map((r) => r.channelId))];
	const channels =
		channelIds.length === 0
			? []
			: await ctx.repo.select(notificationChannel, inArray(notificationChannel.id, channelIds));
	const names = new Map(channels.map((c) => [c.id, c.name]));
	return {
		items: page.items.map((r) => toDeliveryDto(r, names.get(r.channelId) ?? null)),
		nextCursor: page.nextCursor,
	};
}
