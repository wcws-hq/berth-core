import { type DbOrTx, instanceSetting } from "@wcws/db";
import {
	HOSTNAME_RE,
	type PolicyContext,
	type PublishPolicy,
	type ResourcePolicy,
} from "@wcws/shared";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

const POLICY_KEY = "org.policy";

const registryHost = z
	.string()
	.toLowerCase()
	.regex(
		/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/,
		"must be a registry host, optionally with a port",
	);

export const OrgPolicySchema = z.object({
	/** Empty list means any registry is allowed. */
	allowedRegistries: z.array(registryHost).max(64).default([]),
	allowBaselineProfile: z.boolean().default(false),
	blockLatestTag: z.boolean().default(false),
	/** Null means the platform maximum of the spec (50). */
	maxReplicas: z.number().int().min(1).max(50).nullable().default(null),
	baseDomain: z
		.string()
		.toLowerCase()
		.regex(HOSTNAME_RE, "must be a valid hostname")
		.nullable()
		.default(null),
	acmeEmail: z.email().nullable().default(null),
	/** Lets registries on loopback (for example localhost:5001) be added and tested. Off by default (SSRF guard). */
	allowLocalRegistries: z.boolean().default(false),
	/**
	 * Lets notification channels (self-hosted Gotify, ntfy, SMTP, webhooks) target loopback and LAN addresses.
	 * Off by default (SSRF guard). Link-local and cloud metadata addresses stay blocked either way.
	 */
	allowPrivateNotificationTargets: z.boolean().default(false),
	/**
	 * Lets single sign-on providers (self-hosted Keycloak, Authentik, ...) live on loopback or LAN addresses, and plain http
	 * for them. Off by default (SSRF guard). Link-local and cloud metadata addresses stay blocked either way.
	 */
	allowPrivateSsoProviders: z.boolean().default(false),
	/**
	 * Lets uptime checks that run from a node reach private and loopback addresses of that node's network even when the
	 * check is not bound to a service on it. Off by default. Cloud metadata addresses stay blocked either way.
	 */
	allowPrivateProbes: z.boolean().default(false),
	/**
	 * Lets a database import read from a server on a loopback or private address (an old server on the office or cloud
	 * network). Off by default (SSRF guard). Link-local and cloud metadata addresses stay blocked either way.
	 */
	allowPrivateImportSources: z.boolean().default(false),
	/** Scan every image with the node's scanner before it is rolled out. */
	scanImages: z.boolean().default(false),
	/** With scanning on, a CRITICAL finding fails the deployment. */
	blockCriticalVulnerabilities: z.boolean().default(true),
	/**
	 * Registry (host, optional port) that git builds push to. Used only when the build node is not the node that
	 * runs the service, or the runtime is Kubernetes: on one Docker node the image is built and run there and never
	 * pushed. Credentials come from a registry entry with the same host.
	 */
	buildRegistry: registryHost.default("localhost:5001"),
	/** Lets services publish ports on their node (`ports[].publish`). Off by default: published ports bypass the edge proxy. */
	allowPublishedPorts: z.boolean().default(false),
	/** Lets a published port bind an address other than 127.0.0.1 (0.0.0.0 reaches the network). Kubernetes NodePorts always do. */
	allowPublishOnAllInterfaces: z.boolean().default(false),
	/** Lets a published port be below 1024. Platform and system ports stay blocked either way. */
	allowPrivilegedHostPorts: z.boolean().default(false),
	/**
	 * Lets a service join existing Docker networks next to its environment network (`extraNetworks`). Off by default: a
	 * shared network connects the service to whatever else is attached to it. Networks of the platform stay blocked either way.
	 */
	allowExtraNetworks: z.boolean().default(false),
	/** Most memory one replica of a service may be given, in MiB. Null means no limit. */
	maxMemoryMiB: z.number().int().min(32).max(262_144).nullable().default(null),
	/** Most CPU one replica may be given, in millicores (1000 is one core). Null means no limit. */
	maxCpuMillis: z.number().int().min(50).max(64_000).nullable().default(null),
	/** Most volumes one service may have. Null means no limit. */
	maxVolumes: z.number().int().min(0).max(64).nullable().default(null),
	/** Largest size of one volume, in GiB. Null means no limit. Docker volumes are not size limited by the engine itself. */
	maxVolumeGiB: z.number().int().min(1).max(10_000).nullable().default(null),
	/**
	 * Lets a service take a longer path on a host another service serves at a shorter one (`/login` next to `/`). Off by
	 * default: the longer route wins, so the new service would capture part of the other one. Only new domains are checked.
	 */
	allowDomainPathSplit: z.boolean().default(false),
	/**
	 * Once a day, ask each registry whether the tag of a service's image now points at a different image. Nothing is
	 * pulled by it. "Check for updates" on a service works either way.
	 */
	autoCheckImageUpdates: z.boolean().default(true),
	/**
	 * Once a week, scan the image of each running service for known vulnerabilities. Off by default: the scanner image
	 * is about 264 MB and its database cache about 1.7 GB on every server. "Scan now" on a service works either way.
	 */
	autoScanImages: z.boolean().default(false),
	/**
	 * When a service is saved or deployed with a domain that has no DNS record, and one of the organization's DNS
	 * provider tokens can see the zone, create the record. A record that exists is never changed by this. Off by
	 * default: writing to a DNS zone is something an administrator turns on, while Fix DNS stays one click away.
	 */
	autoDnsRecords: z.boolean().default(false),
});
export type OrgPolicy = z.infer<typeof OrgPolicySchema>;

/**
 * PATCH semantics: only the keys the caller sends. `OrgPolicySchema.partial()` would keep each field's default
 * for an omitted key (zod 4 applies a default inside an optional), which silently reset omitted settings.
 */
export const OrgPolicyPatchSchema = z.object(
	Object.fromEntries(
		Object.entries(OrgPolicySchema.shape).map(([key, field]) => [key, field.unwrap().optional()]),
	) as {
		[K in keyof typeof OrgPolicySchema.shape]: z.ZodOptional<
			ReturnType<(typeof OrgPolicySchema.shape)[K]["unwrap"]>
		>;
	},
);

export async function getOrgPolicy(db: DbOrTx, organizationId: string): Promise<OrgPolicy> {
	const row = (
		await db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(
				and(
					eq(instanceSetting.organizationId, organizationId),
					eq(instanceSetting.key, POLICY_KEY),
				),
			)
			.limit(1)
	)[0];
	return OrgPolicySchema.parse(row?.value ?? {});
}

/** Organizations whose stored policy has the boolean `flag` at `value`. An organization with no stored policy has none. */
async function orgsWithFlag(
	db: DbOrTx,
	flag: "autoCheckImageUpdates" | "autoScanImages",
	value: boolean,
): Promise<string[]> {
	const rows = await db
		.select({ organizationId: instanceSetting.organizationId })
		.from(instanceSetting)
		.where(
			and(
				eq(instanceSetting.key, POLICY_KEY),
				sql`${instanceSetting.organizationId} is not null`,
				sql`${instanceSetting.value} ->> ${flag} = ${String(value)}`,
			),
		);
	return rows.flatMap((r) => (r.organizationId ? [r.organizationId] : []));
}

/** Organizations that turned the daily image update check off. Everyone else has it on, stored policy or not. */
export const orgsWithoutImageUpdateChecks = (db: DbOrTx): Promise<string[]> =>
	orgsWithFlag(db, "autoCheckImageUpdates", false);

/** Organizations that turned the weekly vulnerability scan on. It is off for everyone else, stored policy or not. */
export const orgsWithImageScans = (db: DbOrTx): Promise<string[]> =>
	orgsWithFlag(db, "autoScanImages", true);

export async function saveOrgPolicy(
	db: DbOrTx,
	organizationId: string,
	policy: OrgPolicy,
): Promise<void> {
	await db
		.insert(instanceSetting)
		.values({ organizationId, key: POLICY_KEY, value: policy })
		.onConflictDoUpdate({
			target: [instanceSetting.organizationId, instanceSetting.key],
			targetWhere: sql`organization_id is not null`,
			set: { value: policy, updatedAt: new Date() },
		});
}

export function toPolicyContext(policy: OrgPolicy): PolicyContext {
	return {
		allowedRegistries: policy.allowedRegistries,
		allowBaselineProfile: policy.allowBaselineProfile,
		blockLatestTag: policy.blockLatestTag,
		allowPublishedPorts: policy.allowPublishedPorts,
		allowPublishOnAllInterfaces: policy.allowPublishOnAllInterfaces,
		allowPrivateImportSources: policy.allowPrivateImportSources,
		allowPrivilegedHostPorts: policy.allowPrivilegedHostPorts,
		allowExtraNetworks: policy.allowExtraNetworks,
		...(policy.maxReplicas === null ? {} : { maxReplicas: policy.maxReplicas }),
		...(policy.maxMemoryMiB === null ? {} : { maxMemoryMiB: policy.maxMemoryMiB }),
		...(policy.maxCpuMillis === null ? {} : { maxCpuMillis: policy.maxCpuMillis }),
		...(policy.maxVolumes === null ? {} : { maxVolumes: policy.maxVolumes }),
		...(policy.maxVolumeGiB === null ? {} : { maxVolumeGiB: policy.maxVolumeGiB }),
	};
}

/** The part of the policy a node re-checks before it publishes a port. */
export function toPublishPolicy(policy: OrgPolicy): PublishPolicy {
	return {
		allowPublishedPorts: policy.allowPublishedPorts,
		allowAllInterfaces: policy.allowPublishOnAllInterfaces,
		allowPrivilegedPorts: policy.allowPrivilegedHostPorts,
	};
}

/** The resource ceilings a node re-checks. Null means no limit. */
export function toResourcePolicy(policy: OrgPolicy): ResourcePolicy {
	return {
		maxMemoryMiB: policy.maxMemoryMiB,
		maxCpuMillis: policy.maxCpuMillis,
		maxVolumes: policy.maxVolumes,
		maxVolumeGiB: policy.maxVolumeGiB,
	};
}
