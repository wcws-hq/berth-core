import { z } from "zod";
import { audit, orgProcedure, router } from "../../trpc";
import { exportProject, ImportInput, importProject } from "./bundle";

export const projectBundleRouter = router({
	/**
	 * The portable bundle of a project (structure only, no secret values, no installation ids). A mutation
	 * rather than a query because it is audited, and a GET must not leave a trail or be cached: the audit
	 * entry is written before the bundle is returned, so an export cannot happen unrecorded.
	 */
	export: orgProcedure("project", "read")
		.meta({ rateLimit: { name: "project.export", max: 30, windowSec: 60 } })
		.input(z.object({ projectId: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const bundle = await exportProject(ctx, input.projectId);
			await audit.record(ctx, {
				action: "project.export",
				resourceType: "project",
				resourceId: input.projectId,
				resourceName: bundle.project.name,
				metadata: {
					environments: bundle.environments.length,
					services: bundle.services.length,
					stacks: bundle.stacks.length,
					secretNames: bundle.secrets.length,
				},
			});
			return bundle;
		}),

	/**
	 * Creates a project from a bundle in one transaction: tags, environments, stacks and services (policy
	 * evaluated per service). Creates no secret and deploys nothing; the result lists the secrets to create.
	 */
	import: orgProcedure("project", "create")
		.meta({ rateLimit: { name: "project.import", max: 10, windowSec: 60 } })
		.input(ImportInput)
		.mutation(({ ctx, input }) => importProject(ctx, input)),
});
