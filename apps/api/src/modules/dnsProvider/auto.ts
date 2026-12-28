import { node, type service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { type DnsFixResult, expectedAddressOf } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { audit, type OrgContext } from "../../trpc";
import { getOrgPolicy } from "../settings/service";
import { createMissingRecords, DnsRecords, type RecordsEnv } from "./records";

const log = getLogger("dns-provider.auto");

type ServiceRow = typeof service.$inferSelect;

/** The public address of the server a service runs on, as its agent reported it, or null. */
export async function serverAddressOf(
	db: RecordsEnv["db"],
	organizationId: string,
	svc: Pick<ServiceRow, "nodeId" | "spec">,
): Promise<string | null> {
	const [target] = await db
		.select({ info: node.info })
		.from(node)
		.where(and(eq(node.id, svc.nodeId ?? svc.spec.nodeId), eq(node.organizationId, organizationId)))
		.limit(1);
	return target ? expectedAddressOf(target.info) : null;
}

/**
 * Automatic DNS for a service that was just saved or is being deployed: when the organization allows it, create the
 * records its domains are missing (never change one that exists). `record` writes the audit entry of each record
 * created. Nothing here may stop a save or a deployment, so every failure is a note in the result, or a log line.
 */
export async function createRecordsForService(
	env: RecordsEnv,
	svc: Pick<ServiceRow, "nodeId" | "spec">,
	record: (created: DnsFixResult) => Promise<void>,
): Promise<DnsFixResult[]> {
	try {
		if (svc.spec.domains.length === 0) return [];
		if (!(await getOrgPolicy(env.db, env.organizationId)).autoDnsRecords) return [];
		const expected = await serverAddressOf(env.db, env.organizationId, svc);
		const results = await createMissingRecords(new DnsRecords(env), svc.spec, expected);
		for (const r of results) if (r.outcome === "created") await record(r);
		return results;
	} catch (err) {
		log.error({ err }, "automatic DNS records failed");
		return [];
	}
}

/** `createRecordsForService` for a save made by a person: each record created is audited as theirs. */
export function recordsAfterSave(
	ctx: OrgContext,
	svc: Pick<ServiceRow, "id" | "name" | "nodeId" | "spec">,
): Promise<DnsFixResult[]> {
	return createRecordsForService(
		{ db: ctx.deps.db, keyring: ctx.deps.keyring, organizationId: ctx.org.orgId },
		svc,
		async (created) => {
			await audit.record(ctx, {
				action: "service.fix_dns",
				resourceType: "service",
				resourceId: svc.id,
				resourceName: svc.name,
				metadata: {
					host: created.host,
					automatic: true,
					provider: created.providerName,
					before: created.before,
					after: created.after,
				},
			});
		},
	);
}
