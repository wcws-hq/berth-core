import { z } from "zod";
import { PageInput } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import {
	addChecksFromService,
	CheckCreateInput,
	CheckTestInput,
	CheckUpdateInput,
	createCheck,
	deleteCheck,
	getCheck,
	listChecks,
	listResults,
	testCheck,
	updateCheck,
	uptimeSummary,
} from "./checks";
import {
	createIncident,
	createMaintenance,
	deleteIncident,
	deleteMaintenance,
	IncidentCreateInput,
	IncidentListInput,
	IncidentUpdateInput,
	listIncidents,
	listMaintenance,
	MaintenanceCreateInput,
	MaintenanceListInput,
	MaintenanceUpdateInput,
	updateIncident,
	updateMaintenance,
} from "./incidents";
import {
	createStatusPage,
	deleteStatusPage,
	getStatusPage,
	listStatusPages,
	previewStatusPage,
	StatusPageCreateInput,
	StatusPagePreviewInput,
	StatusPageUpdateInput,
	setStatusPagePublished,
	updateStatusPage,
} from "./status-page";

const Id = z.string().min(1).max(64);

const check = router({
	/** Org-wide without `serviceId`; the page and a service's Uptime tab use the same list. */
	list: orgProcedure("uptime", "read")
		.input(PageInput.extend({ serviceId: Id.optional() }))
		.query(({ ctx, input }) => listChecks(ctx, input)),

	get: orgProcedure("uptime", "read")
		.input(z.object({ id: Id }))
		.query(({ ctx, input }) => getCheck(ctx, input.id)),

	/** The newest answers of one check, errors included (members only). */
	results: orgProcedure("uptime", "read")
		.input(z.object({ id: Id, limit: z.number().int().min(1).max(200).default(50) }))
		.query(({ ctx, input }) => listResults(ctx, input.id, input.limit)),

	create: orgProcedure("uptime", "create")
		.meta({ rateLimit: { name: "uptime.create", max: 60, windowSec: 60 } })
		.input(CheckCreateInput)
		.mutation(({ ctx, input }) => createCheck(ctx, input)),

	update: orgProcedure("uptime", "update")
		.input(CheckUpdateInput)
		.mutation(({ ctx, input }) => updateCheck(ctx, input)),

	delete: orgProcedure("uptime", "delete")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteCheck(ctx, input.id)),

	/** One check for each public domain of a service. */
	addFromService: orgProcedure("uptime", "create")
		.meta({ rateLimit: { name: "uptime.create", max: 60, windowSec: 60 } })
		.input(
			z.object({
				serviceId: Id,
				vantage: z.enum(["control-plane", "node"]).default("control-plane"),
			}),
		)
		.mutation(({ ctx, input }) => addChecksFromService(ctx, input)),

	/** Run a check once, saved or not, and show the answer. Nothing is recorded. */
	test: orgProcedure("uptime", "test")
		.meta({ rateLimit: { name: "uptime.test", max: 20, windowSec: 60 } })
		.input(CheckTestInput)
		.mutation(({ ctx, input }) => testCheck(ctx, input)),
});

const incident = router({
	list: orgProcedure("uptime", "read")
		.input(PageInput.extend(IncidentListInput.shape))
		.query(({ ctx, input }) => listIncidents(ctx, input)),

	create: orgProcedure("uptime", "create")
		.input(IncidentCreateInput)
		.mutation(({ ctx, input }) => createIncident(ctx, input)),

	update: orgProcedure("uptime", "update")
		.input(IncidentUpdateInput)
		.mutation(({ ctx, input }) => updateIncident(ctx, input)),

	delete: orgProcedure("uptime", "delete")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteIncident(ctx, input.id)),
});

const maintenance = router({
	list: orgProcedure("uptime", "read")
		.input(PageInput.extend(MaintenanceListInput.shape))
		.query(({ ctx, input }) => listMaintenance(ctx, input)),

	create: orgProcedure("uptime", "create")
		.input(MaintenanceCreateInput)
		.mutation(({ ctx, input }) => createMaintenance(ctx, input)),

	update: orgProcedure("uptime", "update")
		.input(MaintenanceUpdateInput)
		.mutation(({ ctx, input }) => updateMaintenance(ctx, input)),

	delete: orgProcedure("uptime", "delete")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteMaintenance(ctx, input.id)),
});

const statusPage = router({
	list: orgProcedure("statusPage", "read")
		.input(PageInput)
		.query(({ ctx, input }) => listStatusPages(ctx, input)),

	get: orgProcedure("statusPage", "read")
		.input(z.object({ id: Id }))
		.query(({ ctx, input }) => getStatusPage(ctx, input.id)),

	/** The page as the public would see it, for a page that is unpublished or not saved yet. */
	preview: orgProcedure("statusPage", "read")
		.meta({ rateLimit: { name: "statusPage.preview", max: 60, windowSec: 60 } })
		.input(StatusPagePreviewInput)
		.query(({ ctx, input }) => previewStatusPage(ctx, input)),

	create: orgProcedure("statusPage", "create")
		.input(StatusPageCreateInput)
		.mutation(({ ctx, input }) => createStatusPage(ctx, input)),

	update: orgProcedure("statusPage", "update")
		.input(StatusPageUpdateInput)
		.mutation(({ ctx, input }) => updateStatusPage(ctx, input)),

	/** Making a page public (or private again) is its own permission. */
	setPublished: orgProcedure("statusPage", "publish")
		.input(z.object({ id: Id, published: z.boolean() }))
		.mutation(({ ctx, input }) => setStatusPagePublished(ctx, input.id, input.published)),

	delete: orgProcedure("statusPage", "delete")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteStatusPage(ctx, input.id)),
});

export const uptimeRouter = router({
	check,
	incident,
	maintenance,
	statusPage,
	/** Checks by state and open incidents, for the page header. */
	summary: orgProcedure("uptime", "read").query(({ ctx }) => uptimeSummary(ctx)),
});
