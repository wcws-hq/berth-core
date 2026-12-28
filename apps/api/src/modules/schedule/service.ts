import { environment, project, schedule, scheduleRun, service } from "@wcws/db";
import { AppError, EXEC_TIMEOUT_MAX_SEC, newId } from "@wcws/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { type CronLimits, nextRunAfter, validateCron } from "../backup/cron";
import { loadServiceContext } from "../deploy/context";
import { getAgentHub } from "../gateway/hub";
import { COMMAND_MESSAGE, CommandFields, exactlyOneCommand } from "./command";
import {
	executeRun,
	hasActiveRun,
	insertRun,
	reapStaleRuns,
	type ScheduleRuntime,
	skipReason,
} from "./runner";

const Id = z.string().min(1).max(64);
const Name = z.string().trim().min(1).max(64);

/** Five-field cron has one minute resolution, so every valid expression satisfies the one minute minimum. */
const SCHEDULE_CRON_LIMITS: CronLimits = { minIntervalMs: 60_000, noun: "Schedules" };

export const runtimeOf = (ctx: Pick<OrgContext, "deps">): ScheduleRuntime => ({
	db: ctx.deps.db,
	hub: getAgentHub,
	now: () => new Date(),
});

/* ------------------------------------------------------------------ inputs */

/** A schedule runs a user-supplied command inside a service, which is what the terminal does: same permission. */
const EXEC_PERMISSION = "terminal:exec";

function requireExec(ctx: Pick<OrgContext, "perms">, what: string): void {
	if (!ctx.perms.has(EXEC_PERMISSION)) {
		throw new AppError(
			"FORBIDDEN",
			`To ${what} you need the terminal permission (${EXEC_PERMISSION}), because a schedule runs a command inside a service like the terminal does. Owners have it by default.`,
		);
	}
}
const TimeoutSec = z.number().int().min(1).max(EXEC_TIMEOUT_MAX_SEC);
const Cron = z.string().trim().min(1).max(100);

export const ScheduleCreateInput = z
	.object({
		serviceId: Id,
		name: Name,
		cron: Cron,
		...CommandFields,
		timeoutSec: TimeoutSec.default(300),
		enabled: z.boolean().default(true),
	})
	.refine(exactlyOneCommand, { message: COMMAND_MESSAGE, path: ["command"] });

export const ScheduleUpdateInput = z
	.object({
		id: Id,
		name: Name.optional(),
		cron: Cron.optional(),
		...CommandFields,
		timeoutSec: TimeoutSec.optional(),
		enabled: z.boolean().optional(),
	})
	.refine((v) => v.command === undefined || v.argv === undefined, {
		message: COMMAND_MESSAGE,
		path: ["command"],
	});

export type ScheduleCreateInput = z.infer<typeof ScheduleCreateInput>;
export type ScheduleUpdateInput = z.infer<typeof ScheduleUpdateInput>;

/* -------------------------------------------------------------------- DTOs */

type ScheduleRow = typeof schedule.$inferSelect;
type RunRow = typeof scheduleRun.$inferSelect;
type LastRun = { status: RunRow["status"]; at: string; exitCode: number | null };

const toScheduleDto = (
	r: ScheduleRow,
	names: {
		serviceName: string | null;
		projectId: string | null;
		projectName: string | null;
		environmentName: string | null;
	},
	last: LastRun | null,
) => ({
	id: r.id,
	serviceId: r.serviceId,
	...names,
	name: r.name,
	cron: r.cron,
	/** The command as the user wrote it: a shell line or an argument list. */
	command:
		r.commandText !== null
			? { kind: "shell" as const, text: r.commandText }
			: { kind: "argv" as const, argv: r.commandArgv ?? [] },
	timeoutSec: r.timeoutSec,
	enabled: r.enabled,
	lastRunAt: r.lastRunAt ? iso(r.lastRunAt) : null,
	nextRunAt: r.nextRunAt ? iso(r.nextRunAt) : null,
	lastRun: last,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

const toRunDto = (
	r: RunRow,
	names: { scheduleName: string | null; serviceName: string | null },
) => ({
	id: r.id,
	scheduleId: r.scheduleId,
	scheduleName: names.scheduleName,
	serviceId: r.serviceId,
	serviceName: names.serviceName,
	status: r.status,
	trigger: r.trigger,
	scheduledFor: r.scheduledFor ? iso(r.scheduledFor) : null,
	exitCode: r.exitCode,
	durationMs: r.durationMs,
	hasOutput: r.outputTail !== null && r.outputTail !== "",
	error: r.error,
	startedAt: iso(r.startedAt),
	finishedAt: r.finishedAt ? iso(r.finishedAt) : null,
});

/** Schedules with their service, project and environment names and their latest run. */
async function decorate(ctx: OrgContext, rows: ScheduleRow[]) {
	if (rows.length === 0) return [];
	const serviceIds = [...new Set(rows.map((r) => r.serviceId))];
	const scheduleIds = rows.map((r) => r.id);
	const [names, runs] = await Promise.all([
		ctx.deps.db
			.select({
				serviceId: service.id,
				serviceName: service.name,
				projectId: project.id,
				projectName: project.name,
				environmentName: environment.name,
			})
			.from(service)
			.innerJoin(environment, eq(environment.id, service.environmentId))
			.innerJoin(project, eq(project.id, environment.projectId))
			.where(and(eq(service.organizationId, ctx.org.orgId), inArray(service.id, serviceIds))),
		ctx.deps.db
			.selectDistinctOn([scheduleRun.scheduleId], {
				scheduleId: scheduleRun.scheduleId,
				status: scheduleRun.status,
				at: scheduleRun.startedAt,
				exitCode: scheduleRun.exitCode,
			})
			.from(scheduleRun)
			.where(
				and(
					eq(scheduleRun.organizationId, ctx.org.orgId),
					inArray(scheduleRun.scheduleId, scheduleIds),
				),
			)
			.orderBy(scheduleRun.scheduleId, desc(scheduleRun.startedAt), desc(scheduleRun.id)),
	]);
	const byService = new Map(names.map((n) => [n.serviceId, n]));
	const lastRun = new Map(runs.map((r) => [r.scheduleId, r]));
	return rows.map((r) => {
		const n = byService.get(r.serviceId);
		const last = lastRun.get(r.id);
		return toScheduleDto(
			r,
			{
				serviceName: n?.serviceName ?? null,
				projectId: n?.projectId ?? null,
				projectName: n?.projectName ?? null,
				environmentName: n?.environmentName ?? null,
			},
			last ? { status: last.status, at: iso(last.at), exitCode: last.exitCode } : null,
		);
	});
}

/* --------------------------------------------------------------- schedules */

export async function listSchedules(ctx: OrgContext, input: PageInput & { serviceId?: string }) {
	const rows = await ctx.repo.query(schedule, {
		where: [
			input.serviceId ? eq(schedule.serviceId, input.serviceId) : undefined,
			keysetBefore(schedule.createdAt, schedule.id, input.cursor),
		],
		orderBy: [desc(schedule.createdAt), desc(schedule.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	return { items: await decorate(ctx, page.items), nextCursor: page.nextCursor };
}

const commandColumns = (input: { command?: string | undefined; argv?: string[] | undefined }) =>
	input.command !== undefined
		? { commandText: input.command, commandArgv: null }
		: input.argv !== undefined
			? { commandText: null, commandArgv: input.argv }
			: {};

const commandKind = (input: { command?: string | undefined; argv?: string[] | undefined }) =>
	input.command !== undefined ? "shell" : input.argv !== undefined ? "argv" : null;

export async function createSchedule(ctx: OrgContext, input: ScheduleCreateInput) {
	requireExec(ctx, "create a schedule");
	const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.serviceId)), "Service");
	const now = new Date();
	const cron = validateCron(input.cron, now, SCHEDULE_CRON_LIMITS);
	const row = await ctx.withTx(async (tx, repo) => {
		const created = await repo.insert(schedule, {
			id: newId("sch"),
			serviceId: svc.id,
			name: input.name,
			cron,
			...commandColumns(input),
			timeoutSec: input.timeoutSec,
			enabled: input.enabled,
			nextRunAt: input.enabled ? nextRunAfter(cron, now) : null,
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "schedule.create",
				resourceType: "schedule",
				resourceId: created.id,
				resourceName: created.name,
				// The command stays out of the audit trail: people paste secrets into command lines.
				metadata: {
					serviceId: svc.id,
					cron,
					command: commandKind(input),
					timeoutSec: input.timeoutSec,
				},
			},
			tx,
		);
		return created;
	});
	return found((await decorate(ctx, [row]))[0], "Schedule");
}

export async function updateSchedule(ctx: OrgContext, input: ScheduleUpdateInput) {
	// Changing WHAT runs is running a command in the service; renaming, rescheduling or switching it on or off is not.
	if (input.command !== undefined || input.argv !== undefined)
		requireExec(ctx, "change a schedule's command");
	const existing = found(await ctx.repo.selectOne(schedule, eq(schedule.id, input.id)), "Schedule");
	const now = new Date();
	const cron =
		input.cron === undefined ? existing.cron : validateCron(input.cron, now, SCHEDULE_CRON_LIMITS);
	const enabled = input.enabled ?? existing.enabled;
	// The next firing is recomputed whenever the cron changes or the schedule is switched on.
	const reschedule = input.cron !== undefined || (input.enabled === true && !existing.enabled);
	const row = await ctx.withTx(async (tx, repo) => {
		const [updated] = await repo.update(
			schedule,
			{
				...(input.name !== undefined ? { name: input.name } : {}),
				cron,
				...commandColumns(input),
				...(input.timeoutSec !== undefined ? { timeoutSec: input.timeoutSec } : {}),
				enabled,
				...(!enabled
					? { nextRunAt: null }
					: reschedule
						? { nextRunAt: nextRunAfter(cron, now) }
						: {}),
				updatedAt: now,
			},
			eq(schedule.id, existing.id),
		);
		const next = found(updated, "Schedule");
		await audit.record(
			ctx,
			{
				action: "schedule.update",
				resourceType: "schedule",
				resourceId: next.id,
				resourceName: next.name,
				metadata: {
					serviceId: next.serviceId,
					changed: [
						...(input.name !== undefined ? ["name"] : []),
						...(input.cron !== undefined ? ["cron"] : []),
						...(commandKind(input) ? ["command"] : []),
						...(input.timeoutSec !== undefined ? ["timeoutSec"] : []),
						...(input.enabled !== undefined ? ["enabled"] : []),
					],
				},
			},
			tx,
		);
		return next;
	});
	return found((await decorate(ctx, [row]))[0], "Schedule");
}

export function deleteSchedule(ctx: OrgContext, id: string) {
	return ctx.withTx(async (tx, repo) => {
		const [row] = await repo.remove(schedule, eq(schedule.id, id));
		const removed = found(row, "Schedule");
		await audit.record(
			ctx,
			{
				action: "schedule.delete",
				resourceType: "schedule",
				resourceId: id,
				resourceName: removed.name,
				metadata: { serviceId: removed.serviceId },
			},
			tx,
		);
		return { ok: true as const };
	});
}

/* -------------------------------------------------------------------- runs */

/**
 * Run a schedule now. The run row and its audit entry commit first; the command then runs in the background
 * and the outcome lands on the row. A stopped service is refused: the run is recorded as skipped and nothing is sent.
 */
export async function runNow(ctx: OrgContext, id: string) {
	requireExec(ctx, "run a schedule");
	const s = found(await ctx.repo.selectOne(schedule, eq(schedule.id, id)), "Schedule");
	const rt = runtimeOf(ctx);
	const now = rt.now();
	const svcContext = await loadServiceContext(ctx.deps.db, s.serviceId);
	const reason = skipReason(svcContext);
	await reapStaleRuns(ctx.deps.db, now);
	if (!reason && (await hasActiveRun(ctx.deps.db, s.id))) {
		throw new AppError("CONFLICT", "A run of this schedule is already in progress.");
	}
	const run = await ctx.withTx(async (tx) => {
		const created = await insertRun(tx, s, {
			status: reason ? "skipped" : "running",
			trigger: "manual",
			now,
			scheduledFor: null,
			reason,
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "schedule.run",
				resourceType: "schedule",
				resourceId: s.id,
				resourceName: s.name,
				metadata: {
					serviceId: s.serviceId,
					runId: created.id,
					trigger: "manual",
					skipped: Boolean(reason),
				},
			},
			tx,
		);
		return created;
	});
	if (!reason) {
		void executeRun(rt, {
			id: run.id,
			organizationId: ctx.org.orgId,
			scheduleId: s.id,
			serviceId: s.serviceId,
		});
	}
	return toRunDto(run, { scheduleName: s.name, serviceName: svcContext.svc.name });
}

export type ListRunsInput = PageInput & {
	scheduleId?: string;
	serviceId?: string;
	status?: RunRow["status"];
};

export async function listRuns(ctx: OrgContext, input: ListRunsInput) {
	const rows = await ctx.repo.query(scheduleRun, {
		where: [
			input.scheduleId ? eq(scheduleRun.scheduleId, input.scheduleId) : undefined,
			input.serviceId ? eq(scheduleRun.serviceId, input.serviceId) : undefined,
			input.status ? eq(scheduleRun.status, input.status) : undefined,
			keysetBefore(scheduleRun.startedAt, scheduleRun.id, input.cursor),
		],
		orderBy: [desc(scheduleRun.startedAt), desc(scheduleRun.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.startedAt, r.id));
	const scheduleIds = [...new Set(page.items.map((r) => r.scheduleId))];
	const serviceIds = [...new Set(page.items.map((r) => r.serviceId))];
	const [schedules, services] = await Promise.all([
		scheduleIds.length === 0 ? [] : ctx.repo.select(schedule, inArray(schedule.id, scheduleIds)),
		serviceIds.length === 0 ? [] : ctx.repo.select(service, inArray(service.id, serviceIds)),
	]);
	const sName = new Map(schedules.map((x) => [x.id, x.name]));
	const vName = new Map(services.map((x) => [x.id, x.name]));
	return {
		items: page.items.map((r) =>
			toRunDto(r, {
				scheduleName: sName.get(r.scheduleId) ?? null,
				serviceName: vName.get(r.serviceId) ?? null,
			}),
		),
		nextCursor: page.nextCursor,
	};
}

/** One run with its output (the end of what the command printed, scrubbed). */
export async function getRun(ctx: OrgContext, id: string) {
	const run = found(await ctx.repo.selectOne(scheduleRun, eq(scheduleRun.id, id)), "Run");
	const [s, svc] = await Promise.all([
		ctx.repo.selectOne(schedule, eq(schedule.id, run.scheduleId)),
		ctx.repo.selectOne(service, eq(service.id, run.serviceId)),
	]);
	const dto = toRunDto(run, { scheduleName: s?.name ?? null, serviceName: svc?.name ?? null });
	// What a command printed (and an error that may quote it) is a container shell's output: it goes only to callers who
	// may open a shell themselves. Everyone else sees the status, the times and the exit code.
	if (!ctx.perms.has(EXEC_PERMISSION)) {
		return { ...dto, error: null, output: "", outputTruncated: false, outputHidden: true as const };
	}
	return {
		...dto,
		output: run.outputTail ?? "",
		outputTruncated: run.outputTruncated,
		outputHidden: false as const,
	};
}
