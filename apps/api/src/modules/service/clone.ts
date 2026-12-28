import { environment, node, type ScopedRepo, secret, service, type Tx } from "@wcws/db";
import { AppError, parseRedirectTarget, type ServiceSpec, slug } from "@wcws/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { audit, type OrgContext, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { provisionService, recordPolicyViolation } from "../template/provision";
import { hostIsClaimed } from "./routing-rules";
import { domainInUse, referencedSecretNames } from "./service";

const EnvId = z.string().min(1).max(64);

/** Candidates tried per host before giving up (`-copy`, `-copy-2`, ... `-copy-50`). */
const MAX_HOST_ATTEMPTS = 50;
const MAX_LABEL = 63;
const MAX_HOST = 253;

type DomainClash = {
	from: string;
	to: string;
	/** A certificate was attached to the old host; it does not cover the new one, so it was dropped. */
	certificateDropped: boolean;
};

export type CloneResult = {
	id: string;
	name: string;
	environmentId: string;
	kind: "app" | "database";
	nodeId: string;
	currentRevision: 1;
	/** Hosts that were already in use and were renamed in the copy. */
	domainClashes: DomainClash[];
	/** Environment secrets the copy references that the target environment does not have. */
	missingSecrets: string[];
	/** True when `missingSecrets` is not empty: the copy exists but cannot be deployed until they are created. */
	needsSecrets: boolean;
	/** Published host ports are exclusive per node, so the copy never publishes any. */
	publishedPortsDropped: number;
};

/** `app.example.com` -> `app-copy.example.com`, `app-copy-2.example.com`, ... Stays a valid hostname. */
export function copyHost(host: string, attempt: number): string {
	// A wildcard keeps its `*.` and renames the base: `*.apps.example.com` -> `*.apps-copy.example.com`.
	if (host.startsWith("*.")) return `*.${copyHost(host.slice(2), attempt)}`;
	const suffix = attempt <= 1 ? "-copy" : `-copy-${attempt}`;
	const [first = "", ...rest] = host.split(".");
	const tail = rest.length > 0 ? `.${rest.join(".")}` : "";
	const room = Math.max(1, Math.min(MAX_LABEL, MAX_HOST - tail.length) - suffix.length);
	return `${first.slice(0, room)}${suffix}${tail}`;
}

/** What the database decides: is a host (with these paths) or a redirect source already claimed? */
export type HostChecks = {
	domainTaken(host: string, paths: readonly string[]): Promise<boolean>;
	redirectTaken(host: string): Promise<boolean>;
};

/**
 * Renames every domain host (and redirect source host) of a copied spec that another service already
 * uses, so the copy never collides with its original. All domains of one host move together, a
 * redirect whose source or target was renamed follows it, and the new names avoid every host the
 * copy itself uses. A certificate attached to a renamed host is dropped: it was issued for the old name.
 */
export async function regenerateHosts(
	spec: ServiceSpec,
	checks: HostChecks,
): Promise<{ spec: ServiceSpec; clashes: DomainClash[] }> {
	const pathsByHost = new Map<string, string[]>();
	for (const d of spec.domains)
		pathsByHost.set(d.host, [...(pathsByHost.get(d.host) ?? []), d.path]);
	const reserved = new Set<string>([
		...pathsByHost.keys(),
		...spec.redirects.flatMap((r) => (r.fromHost ? [r.fromHost] : [])),
	]);
	const renames = new Map<string, string>();

	const rename = async (host: string, taken: (candidate: string) => Promise<boolean>) => {
		if (renames.has(host) || !(await taken(host))) return;
		for (let attempt = 1; attempt <= MAX_HOST_ATTEMPTS; attempt++) {
			const candidate = copyHost(host, attempt);
			if (reserved.has(candidate) || (await taken(candidate))) continue;
			reserved.add(candidate);
			renames.set(host, candidate);
			return;
		}
		throw new AppError("CONFLICT", `Could not find a free hostname for ${host}`);
	};

	for (const [host, paths] of pathsByHost) {
		await rename(host, (candidate) => checks.domainTaken(candidate, paths));
	}
	for (const r of spec.redirects) {
		if (r.fromHost && !pathsByHost.has(r.fromHost)) {
			await rename(r.fromHost, (candidate) => checks.redirectTaken(candidate));
		}
	}

	const clashes: DomainClash[] = [...renames].map(([from, to]) => ({
		from,
		to,
		certificateDropped: spec.domains.some((d) => d.host === from && d.certificateId !== undefined),
	}));
	const domains = spec.domains.map((d) => {
		const to = renames.get(d.host);
		if (to === undefined) return d;
		const { certificateId: _dropped, ...rest } = d;
		return { ...rest, host: to };
	});
	const redirects = spec.redirects.map((r) => {
		const fromHost = r.fromHost === undefined ? undefined : (renames.get(r.fromHost) ?? r.fromHost);
		return {
			...r,
			...(fromHost === undefined ? {} : { fromHost }),
			toUrl: retargetUrl(r.toUrl, renames),
		};
	});
	return { spec: { ...spec, domains, redirects }, clashes };
}

/** Points a redirect target at the renamed host when its host was renamed; any other URL is untouched. */
function retargetUrl(toUrl: string, renames: ReadonlyMap<string, string>): string {
	const parsed = parseRedirectTarget(toUrl);
	if (typeof parsed === "string") return toUrl;
	const to = renames.get(parsed.host);
	if (to === undefined) return toUrl;
	const rest = toUrl.slice(toUrl.indexOf("://") + 3 + parsed.host.length);
	return `${parsed.scheme}://${to}${rest}`;
}

type ServiceRow = typeof service.$inferSelect;

/**
 * First node that is usable (exists in the organization, not revoked): the source's own node when
 * it qualifies, else the first node of `fallbacks` (the services already in the target environment,
 * or the sibling services of an environment clone).
 */
function pickNode(
	preferred: string,
	usable: ReadonlySet<string>,
	fallbacks: readonly (string | null)[],
): string | null {
	if (usable.has(preferred)) return preferred;
	for (const id of fallbacks) if (id !== null && usable.has(id)) return id;
	return null;
}

export async function usableNodeIds(repo: ScopedRepo): Promise<Set<string>> {
	const rows = await repo.select(node);
	return new Set(rows.filter((n) => n.status !== "revoked").map((n) => n.id));
}

type CloneTarget = {
	environmentId: string;
	name: string;
	allowMissingSecrets: boolean;
	usableNodes: ReadonlySet<string>;
	/** Node ids to fall back to, in order, when the source's node is revoked or gone. */
	fallbackNodes: readonly (string | null)[];
};

/**
 * Copies one service into `target.environmentId` through `provisionService`, so policy is evaluated
 * exactly as for a new service. Nothing runs: the copy starts at revision 1, has no deployments, no
 * secret values, no previews, no stack and no auto deploy. The caller owns the transaction and the
 * audit entry for the clone itself.
 */
export async function cloneServiceInto(
	ctx: OrgContext,
	tx: Tx,
	repo: ScopedRepo,
	source: ServiceRow,
	target: CloneTarget,
): Promise<CloneResult> {
	if (source.previewOfId !== null) {
		throw new AppError("BAD_REQUEST", "A preview deployment cannot be cloned");
	}
	const clash = await repo.selectOne(
		service,
		and(eq(service.environmentId, target.environmentId), eq(service.name, target.name)),
	);
	if (clash) {
		throw new AppError(
			"CONFLICT",
			`A service named ${target.name} already exists in that environment`,
		);
	}

	const nodeId = pickNode(source.spec.nodeId, target.usableNodes, target.fallbackNodes);
	if (nodeId === null) {
		throw new AppError("CONFLICT", `No usable node to place ${target.name} on`);
	}

	const missingSecrets = await missingSecretNames(tx, repo, target.environmentId, source.spec);
	if (missingSecrets.length > 0 && !target.allowMissingSecrets) {
		throw new AppError(
			"CONFLICT",
			`The target environment is missing secret(s) ${missingSecrets.join(", ")}. Create them first, or clone with missing secrets allowed.`,
			{ missingSecrets },
		);
	}

	const ports = source.spec.ports.map((p) => ({ container: p.container, protocol: p.protocol }));
	const publishedPortsDropped = source.spec.ports.filter((p) => p.publish !== undefined).length;
	const { spec, clashes } = await regenerateHosts(
		{ ...structuredClone(source.spec), nodeId, ports },
		{
			domainTaken: async (host, paths) => {
				for (const path of paths) if (await domainInUse(tx, host, path)) return true;
				return hostIsClaimed(tx, host, false, {});
			},
			redirectTaken: (host) => hostIsClaimed(tx, host, true, {}),
		},
	);

	const created = await provisionService(ctx, tx, repo, {
		environmentId: target.environmentId,
		name: target.name,
		spec,
		note: `Cloned from ${source.name}`,
		allowMissingSecrets: missingSecrets.length > 0,
	});
	return {
		id: created.id,
		name: created.name,
		environmentId: target.environmentId,
		kind: created.kind,
		nodeId,
		currentRevision: 1,
		domainClashes: clashes,
		missingSecrets,
		needsSecrets: missingSecrets.length > 0,
		publishedPortsDropped,
	};
}

async function missingSecretNames(
	tx: Tx,
	repo: ScopedRepo,
	environmentId: string,
	spec: ServiceSpec,
): Promise<string[]> {
	const wanted = referencedSecretNames(spec);
	if (wanted.length === 0) return [];
	// Names only: the encrypted values are never read.
	const have = new Set(
		(
			await tx
				.select({ name: secret.name })
				.from(secret)
				.where(
					repo.where(secret, eq(secret.environmentId, environmentId), inArray(secret.name, wanted)),
				)
		).map((r) => r.name),
	);
	return wanted.filter((n) => !have.has(n));
}

/** Distinct nodes of the services already in an environment, oldest service first. */
async function environmentNodeIds(
	tx: Tx,
	repo: ScopedRepo,
	environmentId: string,
): Promise<string[]> {
	const rows = await tx
		.select({ nodeId: service.nodeId })
		.from(service)
		.where(repo.where(service, eq(service.environmentId, environmentId)))
		.orderBy(asc(service.createdAt), asc(service.id));
	return [...new Set(rows.flatMap((r) => (r.nodeId === null ? [] : [r.nodeId])))];
}

export const serviceCloneRouter = router({
	/**
	 * Copies a service into the same or another environment of the organization. The copy is never
	 * deployed. Secret values are not copied: when the target environment lacks a referenced secret the
	 * request is refused unless `allowMissingSecrets`, which creates the service and names the secrets.
	 */
	clone: orgProcedure("service", "create")
		.input(
			z.object({
				id: EnvId,
				targetEnvironmentId: EnvId.optional(),
				name: slug,
				allowMissingSecrets: z.boolean().default(false),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				return await ctx.withTx(async (tx, repo) => {
					const source = found(await repo.selectOne(service, eq(service.id, input.id)), "Service");
					const environmentId = input.targetEnvironmentId ?? source.environmentId;
					found(
						await repo.selectOne(environment, eq(environment.id, environmentId)),
						"Environment",
					);
					const result = await cloneServiceInto(ctx, tx, repo, source, {
						environmentId,
						name: input.name,
						allowMissingSecrets: input.allowMissingSecrets,
						usableNodes: await usableNodeIds(repo),
						fallbackNodes: await environmentNodeIds(tx, repo, environmentId),
					});
					await audit.record(
						ctx,
						{
							action: "service.clone",
							resourceType: "service",
							resourceId: result.id,
							resourceName: result.name,
							metadata: {
								sourceId: source.id,
								sourceName: source.name,
								fromEnvironmentId: source.environmentId,
								environmentId,
								renamedDomains: result.domainClashes.length,
								missingSecrets: result.missingSecrets,
							},
						},
						tx,
					);
					return result;
				});
			} catch (error) {
				await recordPolicyViolation(ctx, "service.clone", input.name, error);
				throw error;
			}
		}),
});
