import { service } from "@wcws/db";
import { AppError, type DnsFixResult } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { audit, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { requirePermission } from "../compose/stack";
import { serverAddressOf } from "./auto";
import { DnsRecords, hostsToFix } from "./records";

/** Merged into the `service` router: set the DNS record of a domain of the service at the organization's DNS provider. */
export const serviceDnsRouter = router({
	/**
	 * Create the A record of a domain of the service, or point the one that exists at the service's server. It handles
	 * the www counterpart too when the service redirects www. Only hosts the saved service lists can be touched, so
	 * this cannot be used to edit any other name in a zone. Needs `service:update` and permission to read DNS providers.
	 */
	fixDomainDns: orgProcedure("service", "update")
		.meta({ rateLimit: { name: "service.fixDomainDns", max: 20, windowSec: 60 } })
		.input(z.object({ id: z.string().min(1).max(64), host: z.string().min(1).max(253) }))
		.mutation(async ({ ctx, input }): Promise<{ results: DnsFixResult[] }> => {
			requirePermission(ctx, "dnsProvider:read");
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const hosts = hostsToFix(svc.spec, input.host);
			if (hosts.length === 0) {
				throw new AppError(
					"BAD_REQUEST",
					"That host is not a domain of this service. Save it on the service first.",
				);
			}
			const expected = await serverAddressOf(ctx.deps.db, ctx.org.orgId, svc);
			const records = new DnsRecords({
				db: ctx.deps.db,
				keyring: ctx.deps.keyring,
				organizationId: ctx.org.orgId,
			});
			const results: DnsFixResult[] = [];
			for (const host of hosts) {
				const result = await records.apply(await records.plan(host, expected, true), {
					updates: true,
				});
				results.push(result);
				if (result.outcome === "created" || result.outcome === "updated") {
					await audit.record(ctx, {
						action: "service.fix_dns",
						resourceType: "service",
						resourceId: svc.id,
						resourceName: svc.name,
						metadata: {
							host,
							automatic: false,
							provider: result.providerName,
							before: result.before,
							after: result.after,
						},
					});
				}
			}
			return { results };
		}),
});
