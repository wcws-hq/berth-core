import { z } from "zod";
import { PageInput } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { deployTemplate, describeTemplate, searchTemplates, TemplateDeployInput } from "./service";

export const templateRouter = router({
	/** Search the vendored catalog by name, id or tag. */
	list: orgProcedure("template", "read")
		.input(
			PageInput.extend({
				query: z.string().trim().min(1).max(100).optional(),
				tag: z.string().trim().min(1).max(64).optional(),
			}),
		)
		.query(({ input }) => searchTemplates(input)),

	/** Services, hostname slots, generated secrets (names only) and notes of one template. */
	get: orgProcedure("template", "read")
		.input(z.object({ id: z.string().min(1).max(64) }))
		.query(({ input }) => found(describeTemplate(input.id), "Template")),

	/**
	 * Creates every service and generated secret in one transaction, then queues the deployments in
	 * dependency order. Repeating a request with the same `idempotencyKey` creates nothing new.
	 */
	deploy: orgProcedure("template", "deploy")
		.meta({ rateLimit: { name: "template.deploy", max: 60, windowSec: 60 } })
		.input(TemplateDeployInput)
		.mutation(({ ctx, input }) => deployTemplate(ctx, input)),
});
