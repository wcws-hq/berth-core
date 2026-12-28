import { SCHEDULE_RUN_STATUSES } from "@wcws/db";
import { z } from "zod";
import { PageInput } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import {
	createSchedule,
	deleteSchedule,
	getRun,
	listRuns,
	listSchedules,
	runNow,
	ScheduleCreateInput,
	ScheduleUpdateInput,
	updateSchedule,
} from "./service";

const Id = z.string().min(1).max(64);

const runs = router({
	list: orgProcedure("schedule", "read")
		.input(
			PageInput.extend({
				scheduleId: Id.optional(),
				serviceId: Id.optional(),
				status: z.enum(SCHEDULE_RUN_STATUSES).optional(),
			}),
		)
		.query(({ ctx, input }) => listRuns(ctx, input)),

	/** One run with its output tail. */
	get: orgProcedure("schedule", "read")
		.input(z.object({ id: Id }))
		.query(({ ctx, input }) => getRun(ctx, input.id)),
});

export const scheduleRouter = router({
	runs,

	/** Org-wide without `serviceId`; the overview page and the service tab use the same list. */
	list: orgProcedure("schedule", "read")
		.input(PageInput.extend({ serviceId: Id.optional() }))
		.query(({ ctx, input }) => listSchedules(ctx, input)),

	create: orgProcedure("schedule", "create")
		.input(ScheduleCreateInput)
		.mutation(({ ctx, input }) => createSchedule(ctx, input)),

	update: orgProcedure("schedule", "update")
		.input(ScheduleUpdateInput)
		.mutation(({ ctx, input }) => updateSchedule(ctx, input)),

	delete: orgProcedure("schedule", "delete")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteSchedule(ctx, input.id)),

	/** Starts the command in the workload and returns the run row at once; follow it with `runs.list`. */
	run: orgProcedure("schedule", "run")
		.meta({ rateLimit: { name: "schedule.run", max: 30, windowSec: 60 } })
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => runNow(ctx, input.id)),
});
