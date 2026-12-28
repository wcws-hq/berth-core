import type { Database } from "@wcws/db";
import type { ServiceSpec, Violation } from "@wcws/shared";
import { localNodeId } from "../node/service";

const REASON =
	"This server shares Berth's own proxy, which cannot do DNS challenges or wildcard certificates. Leave the DNS provider on None, and use the Cloudflare proxy (orange cloud) or a certificate you upload.";

/**
 * Domains the single-server proxy cannot serve: one that asks for a DNS challenge (`dnsProviderId`) and a wildcard
 * that has no uploaded certificate. Only a service on the server Berth itself runs on is checked; any other node runs
 * its own proxy, which does both. Shared by `evaluateSpec` and the deploy pipeline, so previews and rollbacks cannot skip it.
 */
export async function singleServerDnsViolations(
	db: Database,
	organizationId: string,
	spec: Pick<ServiceSpec, "domains" | "nodeId">,
): Promise<Violation[]> {
	const asks = spec.domains.some(
		(d) => d.dnsProviderId !== undefined || (d.wildcard === true && d.certificateId === undefined),
	);
	if (!asks || (await localNodeId(db, organizationId)) !== spec.nodeId) return [];
	return spec.domains.flatMap((d, i): Violation[] => [
		...(d.dnsProviderId !== undefined
			? [
					{
						code: "DNS_CHALLENGE_UNSUPPORTED_HERE",
						severity: "error" as const,
						path: `domains.${i}.dnsProviderId`,
						message: `${d.host} cannot use a DNS provider here. ${REASON}`,
					},
				]
			: []),
		...(d.wildcard === true && d.certificateId === undefined
			? [
					{
						code: "DNS_CHALLENGE_UNSUPPORTED_HERE",
						severity: "error" as const,
						path: `domains.${i}.wildcard`,
						message: `${d.host} is a wildcard domain, which needs a DNS challenge or an uploaded certificate. ${REASON}`,
					},
				]
			: []),
	]);
}
