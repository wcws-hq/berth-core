import { uptimeCheck, uptimeIncident, uptimeMaintenance } from "@wcws/db";
import {
	AppError,
	INCIDENT_IMPACTS,
	INCIDENT_STATUSES,
	type IncidentStatus,
	newId,
} from "@wcws/shared";
import { desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { assertChecksOwned } from "./checks";

const Id = z.string().min(1).max(64);
const CheckIds = z.array(Id).min(1).max(60);
const Title = z.string().trim().min(1).max(120);
const Message = z.string().trim().min(1).max(2000);

/** Updates kept on one incident; a longer story belongs in a post-mortem, not the timeline. */
const MAX_UPDATES = 50;
const MAX_MAINTENANCE_MS = 14 * 86_400_000;

type IncidentRow = typeof uptimeIncident.$inferSelect;
type MaintenanceRow = typeof uptimeMaintenance.$inferSelect;

async function checkNames(ctx: OrgContext, ids: readonly string[]): Promise<Map<string, string>> {
	if (ids.length === 0) return new Map();
	const rows = await ctx.repo.query(uptimeCheck, {
		where: [inArray(uptimeCheck.id, [...new Set(ids)])],
	});
	return new Map(rows.map((r) => [r.id, r.name]));
}

const namedChecks = (ids: readonly string[], names: Map<string, string>) =>
	ids.flatMap((id) => {
		const name = names.get(id);
		return name === undefined ? [] : [{ id, name }];
	});

async function toIncidentDtos(ctx: OrgContext, rows: IncidentRow[]) {
	const names = await checkNames(
		ctx,
		rows.flatMap((r) => r.checkIds),
	);
	const nowMs = Date.now();
	return rows.map((r) => ({
		id: r.id,
		kind: r.kind,
		status: r.status,
		impact: r.impact,
		title: r.title,
		message: r.message,
		checks: namedChecks(r.checkIds, names),
		cause: r.cause,
		updates: r.updates,
		startedAt: iso(r.startedAt),
		resolvedAt: r.resolvedAt ? iso(r.resolvedAt) : null,
		durationSec: Math.max(
			0,
			Math.round(((r.resolvedAt?.getTime() ?? nowMs) - r.startedAt.getTime()) / 1000),
		),
	}));
}

/* ------------------------------------------------------------------ incidents */

export const IncidentCreateInput = z.object({
	title: Title,
	message: Message.nullable().default(null),
	impact: z.enum(INCIDENT_IMPACTS).default("down"),
	status: z.enum(INCIDENT_STATUSES).default("investigating"),
	checkIds: CheckIds,
});

export const IncidentUpdateInput = z.object({
	id: Id,
	title: Title.optional(),
	impact: z.enum(INCIDENT_IMPACTS).optional(),
	status: z.enum(INCIDENT_STATUSES).optional(),
	checkIds: CheckIds.optional(),
	/** A new line for the timeline, shown with the status the incident has after this update. */
	message: Message.optional(),
});

export const IncidentListInput = z.object({
	state: z.enum(["open", "resolved", "all"]).default("all"),
	checkId: Id.optional(),
});

export async function listIncidents(
	ctx: OrgContext,
	input: PageInput & z.infer<typeof IncidentListInput>,
) {
	const rows = await ctx.repo.query(uptimeIncident, {
		where: [
			input.state === "open" ? sql`${uptimeIncident.resolvedAt} is null` : undefined,
			input.state === "resolved" ? sql`${uptimeIncident.resolvedAt} is not null` : undefined,
			input.checkId ? sql`${input.checkId} = any(${uptimeIncident.checkIds})` : undefined,
			keysetBefore(uptimeIncident.startedAt, uptimeIncident.id, input.cursor),
		],
		orderBy: [desc(uptimeIncident.startedAt), desc(uptimeIncident.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.startedAt, r.id));
	return { items: await toIncidentDtos(ctx, page.items), nextCursor: page.nextCursor };
}

export async function createIncident(ctx: OrgContext, input: z.infer<typeof IncidentCreateInput>) {
	const checkIds = await assertChecksOwned(ctx, input.checkIds);
	const now = new Date();
	const resolved = input.status === "resolved";
	const row = await ctx.withTx(async (tx, repo) => {
		const created = await repo.insert(uptimeIncident, {
			id: newId("upi"),
			kind: "manual",
			status: input.status,
			impact: input.impact,
			title: input.title,
			message: input.message,
			checkIds,
			updates: input.message
				? [{ at: now.toISOString(), status: input.status, message: input.message }]
				: [],
			startedAt: now,
			resolvedAt: resolved ? now : null,
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "uptime.incident_create",
				resourceType: "uptimeIncident",
				resourceId: created.id,
				resourceName: created.title,
				metadata: { impact: input.impact, status: input.status, checks: checkIds.length },
			},
			tx,
		);
		return created;
	});
	return found((await toIncidentDtos(ctx, [row]))[0], "Incident");
}

function manualOnly(row: IncidentRow): void {
	if (row.kind !== "manual") {
		throw new AppError(
			"BAD_REQUEST",
			"This incident is opened and closed by the check itself. Only incidents written by people can be edited.",
		);
	}
}

export async function updateIncident(ctx: OrgContext, input: z.infer<typeof IncidentUpdateInput>) {
	const existing = found(
		await ctx.repo.selectOne(uptimeIncident, eq(uptimeIncident.id, input.id)),
		"Incident",
	);
	manualOnly(existing);
	const checkIds = input.checkIds
		? await assertChecksOwned(ctx, input.checkIds)
		: existing.checkIds;
	const now = new Date();
	const status: IncidentStatus = input.status ?? existing.status;
	const updates = input.message
		? [...existing.updates, { at: now.toISOString(), status, message: input.message }].slice(
				-MAX_UPDATES,
			)
		: existing.updates;
	const resolvedAt = status === "resolved" ? (existing.resolvedAt ?? now) : null;
	const row = await ctx.withTx(async (tx, repo) => {
		const [updated] = await repo.update(
			uptimeIncident,
			{
				title: input.title ?? existing.title,
				impact: input.impact ?? existing.impact,
				status,
				checkIds,
				updates,
				resolvedAt,
				updatedAt: now,
			},
			eq(uptimeIncident.id, existing.id),
		);
		if (!updated) throw new AppError("NOT_FOUND", "Incident not found");
		await audit.record(
			ctx,
			{
				action: "uptime.incident_update",
				resourceType: "uptimeIncident",
				resourceId: updated.id,
				resourceName: updated.title,
				metadata: { status, impact: updated.impact, posted: input.message !== undefined },
			},
			tx,
		);
		return updated;
	});
	return found((await toIncidentDtos(ctx, [row]))[0], "Incident");
}

export async function deleteIncident(ctx: OrgContext, id: string) {
	const existing = found(
		await ctx.repo.selectOne(uptimeIncident, eq(uptimeIncident.id, id)),
		"Incident",
	);
	manualOnly(existing);
	await ctx.withTx(async (tx, repo) => {
		await repo.remove(uptimeIncident, eq(uptimeIncident.id, existing.id));
		await audit.record(
			ctx,
			{
				action: "uptime.incident_delete",
				resourceType: "uptimeIncident",
				resourceId: existing.id,
				resourceName: existing.title,
			},
			tx,
		);
	});
	return { id: existing.id };
}

/* ------------------------------------------------------------------ maintenance */

const IsoDate = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

export const MaintenanceCreateInput = z
	.object({
		title: Title,
		message: Message.nullable().default(null),
		checkIds: CheckIds,
		startsAt: IsoDate,
		endsAt: IsoDate,
	})
	.refine((m) => m.endsAt.getTime() > m.startsAt.getTime(), {
		message: "The window must end after it starts.",
		path: ["endsAt"],
	})
	.refine((m) => m.endsAt.getTime() - m.startsAt.getTime() <= MAX_MAINTENANCE_MS, {
		message: "A maintenance window can last at most 14 days.",
		path: ["endsAt"],
	});

export const MaintenanceUpdateInput = z.object({
	id: Id,
	title: Title.optional(),
	message: Message.nullable().optional(),
	checkIds: CheckIds.optional(),
	startsAt: IsoDate.optional(),
	endsAt: IsoDate.optional(),
});

export const MaintenanceListInput = z.object({
	when: z.enum(["active", "upcoming", "past", "all"]).default("all"),
});

async function toMaintenanceDtos(ctx: OrgContext, rows: MaintenanceRow[]) {
	const names = await checkNames(
		ctx,
		rows.flatMap((r) => r.checkIds),
	);
	const nowMs = Date.now();
	return rows.map((r) => ({
		id: r.id,
		title: r.title,
		message: r.message,
		checks: namedChecks(r.checkIds, names),
		startsAt: iso(r.startsAt),
		endsAt: iso(r.endsAt),
		phase:
			r.endsAt.getTime() <= nowMs
				? ("past" as const)
				: r.startsAt.getTime() > nowMs
					? ("upcoming" as const)
					: ("active" as const),
	}));
}

export async function listMaintenance(
	ctx: OrgContext,
	input: PageInput & z.infer<typeof MaintenanceListInput>,
) {
	const at = new Date().toISOString();
	const rows = await ctx.repo.query(uptimeMaintenance, {
		where: [
			input.when === "active"
				? sql`${uptimeMaintenance.startsAt} <= ${at}::timestamptz and ${uptimeMaintenance.endsAt} > ${at}::timestamptz`
				: undefined,
			input.when === "upcoming"
				? sql`${uptimeMaintenance.startsAt} > ${at}::timestamptz`
				: undefined,
			input.when === "past" ? sql`${uptimeMaintenance.endsAt} <= ${at}::timestamptz` : undefined,
			keysetBefore(uptimeMaintenance.startsAt, uptimeMaintenance.id, input.cursor),
		],
		orderBy: [desc(uptimeMaintenance.startsAt), desc(uptimeMaintenance.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.startsAt, r.id));
	return { items: await toMaintenanceDtos(ctx, page.items), nextCursor: page.nextCursor };
}

export async function createMaintenance(
	ctx: OrgContext,
	input: z.infer<typeof MaintenanceCreateInput>,
) {
	const checkIds = await assertChecksOwned(ctx, input.checkIds);
	const row = await ctx.withTx(async (tx, repo) => {
		const created = await repo.insert(uptimeMaintenance, {
			id: newId("upm"),
			title: input.title,
			message: input.message,
			checkIds,
			startsAt: input.startsAt,
			endsAt: input.endsAt,
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "uptime.maintenance_create",
				resourceType: "uptimeMaintenance",
				resourceId: created.id,
				resourceName: created.title,
				metadata: {
					checks: checkIds.length,
					startsAt: iso(input.startsAt),
					endsAt: iso(input.endsAt),
				},
			},
			tx,
		);
		return created;
	});
	return found((await toMaintenanceDtos(ctx, [row]))[0], "Maintenance window");
}

export async function updateMaintenance(
	ctx: OrgContext,
	input: z.infer<typeof MaintenanceUpdateInput>,
) {
	const existing = found(
		await ctx.repo.selectOne(uptimeMaintenance, eq(uptimeMaintenance.id, input.id)),
		"Maintenance window",
	);
	const startsAt = input.startsAt ?? existing.startsAt;
	const endsAt = input.endsAt ?? existing.endsAt;
	if (endsAt.getTime() <= startsAt.getTime()) {
		throw new AppError("BAD_REQUEST", "The window must end after it starts.");
	}
	if (endsAt.getTime() - startsAt.getTime() > MAX_MAINTENANCE_MS) {
		throw new AppError("BAD_REQUEST", "A maintenance window can last at most 14 days.");
	}
	const checkIds = input.checkIds
		? await assertChecksOwned(ctx, input.checkIds)
		: existing.checkIds;
	const row = await ctx.withTx(async (tx, repo) => {
		const [updated] = await repo.update(
			uptimeMaintenance,
			{
				title: input.title ?? existing.title,
				message: input.message === undefined ? existing.message : input.message,
				checkIds,
				startsAt,
				endsAt,
				updatedAt: new Date(),
			},
			eq(uptimeMaintenance.id, existing.id),
		);
		if (!updated) throw new AppError("NOT_FOUND", "Maintenance window not found");
		await audit.record(
			ctx,
			{
				action: "uptime.maintenance_update",
				resourceType: "uptimeMaintenance",
				resourceId: updated.id,
				resourceName: updated.title,
				metadata: { checks: checkIds.length, startsAt: iso(startsAt), endsAt: iso(endsAt) },
			},
			tx,
		);
		return updated;
	});
	return found((await toMaintenanceDtos(ctx, [row]))[0], "Maintenance window");
}

export async function deleteMaintenance(ctx: OrgContext, id: string) {
	const existing = found(
		await ctx.repo.selectOne(uptimeMaintenance, eq(uptimeMaintenance.id, id)),
		"Maintenance window",
	);
	await ctx.withTx(async (tx, repo) => {
		await repo.remove(uptimeMaintenance, eq(uptimeMaintenance.id, existing.id));
		await audit.record(
			ctx,
			{
				action: "uptime.maintenance_delete",
				resourceType: "uptimeMaintenance",
				resourceId: existing.id,
				resourceName: existing.title,
			},
			tx,
		);
	});
	return { id: existing.id };
}
