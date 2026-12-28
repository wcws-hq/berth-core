import { slug } from "@wcws/shared";
import { z } from "zod";
import { PageInput } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import { DestinationCreateInput, DestinationUpdateInput } from "./destination";
import { subscribeBackupEvents } from "./events";
import {
	createDestination,
	deleteBackup,
	deleteDestination,
	deleteSchedule,
	getBackupKey,
	listDestinations,
	listRuns,
	listSchedules,
	restoreBackup,
	revealBackupKey,
	ScheduleUpsertInput,
	startManualRun,
	testDestination,
	updateDestination,
	upsertSchedule,
} from "./service";

const Id = z.string().min(1).max(64);

const RunInput = z
	.object({
		serviceId: Id,
		targetId: Id,
		kind: z.enum(["database", "volume"]).default("database"),
		volumeName: slug.optional(),
	})
	.refine((v) => (v.kind === "volume") === (v.volumeName !== undefined), {
		message: "A volume backup names its volume; a database backup does not.",
		path: ["volumeName"],
	});

const destination = router({
	list: orgProcedure("backup", "read")
		.input(PageInput)
		.query(({ ctx, input }) => listDestinations(ctx, input)),

	create: orgProcedure("backup", "create")
		.input(DestinationCreateInput)
		.mutation(({ ctx, input }) => createDestination(ctx, input)),

	update: orgProcedure("backup", "update")
		.input(DestinationUpdateInput)
		.mutation(({ ctx, input }) => updateDestination(ctx, input)),

	delete: orgProcedure("backup", "delete")
		.input(z.object({ id: Id, force: z.boolean().default(false) }))
		.mutation(({ ctx, input }) => deleteDestination(ctx, input)),

	/** A node writes, reads back and deletes a tiny object at the destination with the stored credentials. */
	test: orgProcedure("backup", "update")
		.meta({ rateLimit: { name: "backup.destination.test", max: 10, windowSec: 60 } })
		.input(z.object({ id: Id, nodeId: Id.optional() }))
		.mutation(({ ctx, input }) => testDestination(ctx, input)),
});

const schedule = router({
	list: orgProcedure("backup", "read")
		.input(PageInput.extend({ serviceId: Id.optional() }))
		.query(({ ctx, input }) => listSchedules(ctx, input)),

	upsert: orgProcedure("backup", "update")
		.input(ScheduleUpsertInput)
		.mutation(({ ctx, input }) => upsertSchedule(ctx, input)),

	delete: orgProcedure("backup", "delete")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteSchedule(ctx, input.id)),
});

const runs = router({
	list: orgProcedure("backup", "read")
		.input(
			PageInput.extend({
				serviceId: Id.optional(),
				targetId: Id.optional(),
				status: z.enum(["running", "succeeded", "failed"]).optional(),
				kind: z.enum(["database", "volume"]).optional(),
			}),
		)
		.query(({ ctx, input }) => listRuns(ctx, input)),
});

const key = router({
	/** The public half only. The private half is `reveal`, which needs `secret:reveal`. */
	get: orgProcedure("backup", "read").query(({ ctx }) => getBackupKey(ctx)),

	reveal: orgProcedure("secret", "reveal")
		.meta({ rateLimit: { name: "backup.key.reveal", max: 10, windowSec: 60 } })
		.mutation(({ ctx }) => revealBackupKey(ctx)),
});

export const backupRouter = router({
	destination,
	schedule,
	runs,
	key,

	/** Starts a backup and returns its row at once; follow it with `runs.list` or `events`. */
	run: orgProcedure("backup", "run")
		.meta({ rateLimit: { name: "backup.run", max: 60, windowSec: 60 } })
		.input(RunInput)
		.mutation(({ ctx, input }) => startManualRun(ctx, input)),

	/**
	 * Replaces the data of a running database: `confirm` must equal the service name. Returns at once with
	 * `status: "running"`; the outcome is `restoreStatus` on the run (`runs.list`) and a `restore` event.
	 */
	restore: orgProcedure("backup", "restore")
		.meta({ rateLimit: { name: "backup.restore", max: 20, windowSec: 60 } })
		.input(z.object({ runId: Id, confirm: z.string().max(64).optional() }))
		.mutation(({ ctx, input }) => restoreBackup(ctx, input)),

	/** Deletes a backup and its stored object. */
	delete: orgProcedure("backup", "delete")
		.input(z.object({ runId: Id, force: z.boolean().default(false) }))
		.mutation(({ ctx, input }) => deleteBackup(ctx, input)),

	/** SSE: progress of backups and restores in this organization, optionally of one database. */
	events: orgProcedure("backup", "read")
		.input(z.object({ serviceId: Id.optional() }))
		.subscription(async function* ({ ctx, input, signal }) {
			const orgId = ctx.org.orgId;
			for await (const event of subscribeBackupEvents(
				(e) => e.organizationId === orgId && (!input.serviceId || e.serviceId === input.serviceId),
				signal,
			)) {
				yield {
					kind: event.kind,
					runId: event.runId,
					serviceId: event.serviceId,
					volume: event.volume ?? null,
					status: event.status,
					error: event.error,
					at: event.at,
				};
			}
		}),
});
