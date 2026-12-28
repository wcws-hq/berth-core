import { audit, orgProcedure, router } from "../../trpc";
import { getOrgPolicy, OrgPolicyPatchSchema, OrgPolicySchema, saveOrgPolicy } from "./service";

export const settingsRouter = router({
	get: orgProcedure("settings", "read")
		.output(OrgPolicySchema)
		.query(({ ctx }) => getOrgPolicy(ctx.deps.db, ctx.org.orgId)),

	update: orgProcedure("settings", "update")
		.input(OrgPolicyPatchSchema)
		.output(OrgPolicySchema)
		.mutation(({ ctx, input }) =>
			ctx.deps.db.transaction(async (tx) => {
				const before = await getOrgPolicy(tx, ctx.org.orgId);
				const next = OrgPolicySchema.parse({ ...before, ...input });
				await saveOrgPolicy(tx, ctx.org.orgId, next);
				const changed = Object.keys(input).filter(
					(k) =>
						JSON.stringify(before[k as keyof typeof before]) !==
						JSON.stringify(next[k as keyof typeof next]),
				);
				await audit.record(
					ctx,
					{
						action: "settings.update",
						resourceType: "organization",
						resourceId: ctx.org.orgId,
						resourceName: ctx.org.name,
						metadata: { scope: "policy", changed },
					},
					tx,
				);
				return next;
			}),
		),
});
