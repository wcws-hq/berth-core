import { sha256Hex } from "@wcws/crypto";
import {
	composeStack,
	environment,
	gitProvider,
	instanceSetting,
	node,
	project,
	projectTag,
	registry,
	service,
	type Tx,
	tag,
	toEnvelope,
} from "@wcws/db";
import {
	AppError,
	BUNDLE_FORMAT,
	BUNDLE_VERSION,
	type BundleService,
	type BundleStack,
	canonicalize,
	MAX_BUNDLE_SERVICES,
	newId,
	type ProjectBundle,
	parseProjectBundle,
	registryMatchesImage,
	type ServiceSpecInput,
	type Source,
	slug,
	specSecretNames,
	TagColorSchema,
} from "@wcws/shared";
import { looksLikeSecret, redactDotenv } from "@wcws/templates";
import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { audit, type OrgContext } from "../../trpc";
import { found } from "../../util";
import { repoUrlMatchesProvider } from "../gitProvider/service";
import { getOrgPolicy } from "../settings/service";
import { provisionService, recordPolicyViolation } from "../template/provision";

/** Binds a stack's `.env` ciphertext to its row; the column is registered in `ENVELOPE_COLUMNS`. */
const stackEnvAad = (id: string): string => `compose_stack.env_text:${id}`;

/* ------------------------------------------------------------------ export */

/** Replaces an installation id by a bundle-local ref, numbering refs in order of first use. */
function refs(prefix: string): { of(id: string): string; entries(): Array<[string, string]> } {
	const byId = new Map<string, string>();
	return {
		of(id) {
			const existing = byId.get(id);
			if (existing) return existing;
			const ref = `${prefix}-${byId.size + 1}`;
			byId.set(id, ref);
			return ref;
		},
		entries: () => [...byId],
	};
}

/** The source without the installation-specific ids (provider, registry), which are returned apart. */
type PortableSource = Exclude<Source, { type: "upload" }>;

function stripSource(source: PortableSource): {
	source: PortableSource;
	providerId?: string;
	registryId?: string;
} {
	if (source.type === "image") {
		const { registryId, ...rest } = source;
		return { source: rest, ...(registryId ? { registryId } : {}) };
	}
	const { gitProviderId, ...rest } = source;
	return { source: rest, ...(gitProviderId ? { providerId: gitProviderId } : {}) };
}

/**
 * Reads a project into a bundle. Nothing secret is read: secrets are listed by the names the specs refer
 * to, a stack's `.env` is decrypted only to be redacted, tokens and passwords are never selected, and node,
 * provider, registry and certificate ids are replaced by refs (or dropped). The result is run through
 * `parseProjectBundle`, so whatever is returned can be imported again.
 */
export async function exportProject(ctx: OrgContext, projectId: string): Promise<ProjectBundle> {
	const repo = ctx.repo;
	const proj = found(await repo.selectOne(project, eq(project.id, projectId)), "Project");
	const envs = await repo.query(environment, {
		where: [eq(environment.projectId, proj.id)],
		orderBy: [asc(environment.createdAt), asc(environment.id)],
	});
	const envIds = envs.map((e) => e.id);
	const envRefs = refs("env");
	for (const e of envs) envRefs.of(e.id);

	const services = envIds.length
		? await repo.query(service, {
				// Preview services are ephemeral copies of a pull request; they are not part of the project.
				where: [inArray(service.environmentId, envIds), isNull(service.previewOfId)],
				orderBy: [asc(service.createdAt), asc(service.id)],
				limit: MAX_BUNDLE_SERVICES + 1,
			})
		: [];
	if (services.length > MAX_BUNDLE_SERVICES) {
		throw new AppError(
			"BAD_REQUEST",
			`A project with more than ${MAX_BUNDLE_SERVICES} services cannot be exported.`,
		);
	}
	const stacks = envIds.length
		? await repo.query(composeStack, {
				where: [inArray(composeStack.environmentId, envIds)],
				orderBy: [asc(composeStack.createdAt), asc(composeStack.id)],
			})
		: [];

	const nodeRefs = refs("node");
	const providerRefs = refs("git");
	const registryIds = new Set<string>();
	const stripped: Array<{
		row: (typeof services)[number];
		source: PortableSource;
		providerId?: string;
		registryId?: string;
	}> = [];
	// An uploaded archive belongs to the organization's storage and cannot travel in a bundle: the service is
	// left out and named in `omitted`, so the export (and the importer) can say so.
	const omitted: ProjectBundle["omitted"] = [];
	for (const row of services) {
		const source = row.spec.source;
		if (source.type === "upload") {
			omitted.push({
				environmentRef: envRefs.of(row.environmentId),
				service: row.name,
				reason: "upload_source",
			});
		} else stripped.push({ row, ...stripSource(source) });
	}
	for (const s of stripped) {
		nodeRefs.of(s.row.spec.nodeId);
		if (s.providerId) providerRefs.of(s.providerId);
		if (s.registryId) registryIds.add(s.registryId);
	}
	for (const st of stacks) {
		nodeRefs.of(st.nodeId);
		if (st.git?.gitProviderId) providerRefs.of(st.git.gitProviderId);
	}

	const nodeRows = new Map(
		(nodeRefs.entries().length
			? await repo.select(
					node,
					inArray(
						node.id,
						nodeRefs.entries().map(([id]) => id),
					),
				)
			: []
		).map((n) => [n.id, n]),
	);
	// Only the display fields: the token and webhook secret columns are never selected.
	const providerRows = new Map(
		(providerRefs.entries().length
			? await repo.select(
					gitProvider,
					inArray(
						gitProvider.id,
						providerRefs.entries().map(([id]) => id),
					),
				)
			: []
		).map((p) => [p.id, p]),
	);
	const registryRows = new Map(
		(registryIds.size
			? await repo.select(registry, inArray(registry.id, [...registryIds]))
			: []
		).map((r) => [r.id, r]),
	);

	const secretNames = new Map<string, Set<string>>();
	const redactedValues: ProjectBundle["redactedValues"] = [];
	const bundleServices = stripped.map(
		({ row, source: rawSource, providerId, registryId }): BundleService => {
			const { nodeId, ...rawSpec } = row.spec;
			const environmentRef = envRefs.of(row.environmentId);
			// Credentials typed as plain values never leave: dropped here, only their keys are reported.
			const leave = (field: "env" | "build.args", values: Record<string, string>) => {
				const kept: Record<string, string> = {};
				for (const [key, value] of Object.entries(values)) {
					if (looksLikeSecret(key, value)) {
						redactedValues.push({ environmentRef, service: row.name, field, key });
					} else kept[key] = value;
				}
				return kept;
			};
			const spec = { ...rawSpec, env: leave("env", rawSpec.env) };
			const source: Source =
				rawSource.type === "git" && rawSource.build.type === "dockerfile"
					? {
							...rawSource,
							build: { ...rawSource.build, args: leave("build.args", rawSource.build.args) },
						}
					: rawSource;
			const names = secretNames.get(environmentRef) ?? new Set<string>();
			for (const n of specSecretNames(spec)) names.add(n);
			secretNames.set(environmentRef, names);
			const registryHost = registryId ? registryRows.get(registryId)?.host : undefined;
			const providerRef =
				providerId && providerRows.has(providerId) ? providerRefs.of(providerId) : undefined;
			const stack = row.stackId ? stacks.find((st) => st.id === row.stackId) : undefined;
			return {
				environmentRef,
				name: row.name,
				kind: row.kind === "database" ? "database" : "app",
				nodeRef: nodeRefs.of(nodeId),
				spec: {
					...spec,
					source,
					domains: spec.domains
						.filter((d) => d.wildcard !== true)
						.map(({ certificateId, dnsProviderId, ...d }) => d),
				},
				...(stack ? { stackRef: `stack-${stacks.indexOf(stack) + 1}` } : {}),
				requires: {
					...(providerRef ? { gitProviderRef: providerRef } : {}),
					...(registryHost ? { registryHost } : {}),
					certificateHosts: spec.domains.flatMap((d) =>
						d.certificateId || d.dnsProviderId || d.wildcard === true ? [d.host] : [],
					),
				},
			};
		},
	);

	const bundleStacks = stacks.map((st, i): BundleStack => {
		const redacted = redactDotenv(ctx.deps.keyring.decrypt(st.envText, stackEnvAad(st.id)));
		const providerRef =
			st.git && providerRows.has(st.git.gitProviderId)
				? providerRefs.of(st.git.gitProviderId)
				: undefined;
		return {
			ref: `stack-${i + 1}`,
			environmentRef: envRefs.of(st.environmentId),
			name: st.name,
			slug: st.slug,
			sourceKind: st.sourceKind === "git" && st.git ? "git" : "paste",
			...(st.sourceKind === "git" && st.git
				? { git: { repoUrl: st.git.repoUrl, ref: st.git.ref, composePath: st.git.composePath } }
				: {}),
			yaml: st.yaml,
			envText: redacted.text,
			secretKeys: redacted.secretKeys,
			nodeRef: nodeRefs.of(st.nodeId),
			namePrefix: st.namePrefix,
			requires: providerRef ? { gitProviderRef: providerRef } : {},
		};
	});

	const bundle = {
		format: BUNDLE_FORMAT,
		version: BUNDLE_VERSION,
		project: { name: proj.name, slug: proj.slug, description: proj.description },
		tags: await projectTags(ctx, proj.id),
		environments: envs.map((e) => ({
			ref: envRefs.of(e.id),
			name: e.name,
			slug: e.slug,
			podSecurity: e.podSecurity === "baseline" ? "baseline" : "restricted",
		})),
		nodes: nodeRefs.entries().map(([id, ref]) => {
			const n = nodeRows.get(id);
			return {
				ref,
				name: n?.name ?? ref,
				runtime: n?.runtime === "kubernetes" ? "kubernetes" : "docker",
			};
		}),
		gitProviders: providerRefs.entries().flatMap(([id, ref]) => {
			const p = providerRows.get(id);
			return p ? [{ ref, name: p.name, kind: p.kind, baseUrl: p.baseUrl }] : [];
		}),
		registries: [...new Set([...registryRows.values()].map((r) => r.host))].map((host) => ({
			host,
		})),
		services: bundleServices,
		redactedValues,
		secrets: [...secretNames].flatMap(([environmentRef, names]) =>
			[...names].sort().map((name) => ({ environmentRef, name })),
		),
		stacks: bundleStacks,
		omitted,
	};
	const parsed = parseProjectBundle(bundle);
	if (!parsed.ok) {
		const first = parsed.issues[0];
		throw new AppError(
			"BAD_REQUEST",
			`This project cannot be exported: ${first ? `${first.path}: ${first.message}` : "invalid bundle"}`,
		);
	}
	return parsed.bundle;
}

async function projectTags(
	ctx: OrgContext,
	projectId: string,
): Promise<Array<{ name: string; color: ProjectBundle["tags"][number]["color"] }>> {
	const rows = await ctx.deps.db
		.select({ name: tag.name, color: tag.color })
		.from(projectTag)
		.innerJoin(tag, eq(tag.id, projectTag.tagId))
		.where(and(eq(projectTag.organizationId, ctx.org.orgId), eq(projectTag.projectId, projectId)))
		.orderBy(asc(tag.name));
	return rows.flatMap((r) => {
		const color = TagColorSchema.safeParse(r.color);
		return color.success ? [{ name: r.name, color: color.data }] : [];
	});
}

/* ------------------------------------------------------------------ import */

const MapKey = z.string().min(1).max(255);
const MapValue = z.string().min(1).max(64);
const IdMap = z
	.record(MapKey, MapValue)
	.refine((m) => Object.keys(m).length <= 256, "too many entries")
	.default({});

export const ImportInput = z.object({
	/** Validated with `parseProjectBundle` (size, prototype keys, strict schema) before anything is read. */
	bundle: z.unknown(),
	/** Bundle node ref to a node of this organization. Every ref the bundle uses must be mapped. */
	nodeMap: IdMap,
	/** Bundle git provider ref to a git provider of this organization. */
	gitProviderMap: IdMap,
	/** Registry host to a registry of this organization. */
	registryMap: IdMap,
	projectName: z.string().trim().min(1).max(80).optional(),
	projectSlug: slug.optional(),
	/** Repeating a request with the same key creates nothing new and answers with the first result. */
	idempotencyKey: z
		.string()
		.min(8)
		.max(128)
		.regex(/^[A-Za-z0-9_.:-]+$/, "letters, digits, dot, colon, dash and underscore"),
});
export type ImportInput = z.infer<typeof ImportInput>;

const StoredResultSchema = z.object({
	project: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
	environments: z.array(z.object({ id: z.string(), name: z.string(), slug: z.string() })),
	services: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			environmentId: z.string(),
			environmentSlug: z.string(),
		}),
	),
	stacks: z.array(
		z.object({ id: z.string(), name: z.string(), slug: z.string(), environmentId: z.string() }),
	),
	tags: z.array(z.object({ id: z.string(), name: z.string(), created: z.boolean() })),
	/** Secrets the imported services refer to. They do not exist: create them before deploying. */
	secretsToCreate: z.array(
		z.object({ environmentId: z.string(), environmentSlug: z.string(), name: z.string() }),
	),
	/** Plain variables the export left out because they look like credentials (keys only). */
	redactedValues: z
		.array(
			z.object({
				environmentSlug: z.string(),
				service: z.string(),
				field: z.enum(["env", "build.args"]),
				key: z.string(),
			}),
		)
		.default([]),
	/** Stack `.env` keys that were removed from the bundle because they look like credentials. */
	stackSecretKeys: z.array(
		z.object({ environmentSlug: z.string(), stack: z.string(), keys: z.array(z.string()) }),
	),
	warnings: z.array(z.string()),
});
export type ImportResult = z.infer<typeof StoredResultSchema> & {
	/** True when the idempotency key had been used before and nothing was created. */
	replayed: boolean;
};

const StoredImportSchema = z.object({
	requestHash: z.string(),
	state: z.enum(["pending", "done"]),
	result: StoredResultSchema.optional(),
});
type StoredImport = z.infer<typeof StoredImportSchema>;

const IDEMPOTENCY_PREFIX = "project.import:";
const IDEMPOTENCY_TTL_DAYS = 7;

async function readStored(ctx: OrgContext, key: string): Promise<StoredImport | null> {
	const row = (
		await ctx.deps.db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(
				and(
					eq(instanceSetting.organizationId, ctx.org.orgId),
					eq(instanceSetting.key, IDEMPOTENCY_PREFIX + key),
				),
			)
			.limit(1)
	)[0];
	if (!row) return null;
	const parsed = StoredImportSchema.safeParse(row.value);
	if (!parsed.success)
		throw new AppError("INTERNAL", "The stored idempotency record is unreadable");
	return parsed.data;
}

/**
 * Claims the key inside the import transaction. The unique index on (organization, key) makes a
 * concurrent duplicate wait for this transaction; false means another request already owns the key.
 */
async function claimKey(ctx: OrgContext, tx: Tx, key: string, hash: string): Promise<boolean> {
	await tx
		.delete(instanceSetting)
		.where(
			and(
				eq(instanceSetting.organizationId, ctx.org.orgId),
				sql`${instanceSetting.key} like ${`${IDEMPOTENCY_PREFIX}%`}`,
				lt(instanceSetting.updatedAt, new Date(Date.now() - IDEMPOTENCY_TTL_DAYS * 86_400_000)),
			),
		);
	const claimed = await tx
		.insert(instanceSetting)
		.values({
			organizationId: ctx.org.orgId,
			key: IDEMPOTENCY_PREFIX + key,
			value: { requestHash: hash, state: "pending" } satisfies StoredImport,
		})
		.onConflictDoNothing({
			target: [instanceSetting.organizationId, instanceSetting.key],
			where: sql`organization_id is not null`,
		})
		.returning({ id: instanceSetting.id });
	return claimed.length > 0;
}

function parseBundleOrThrow(raw: unknown): ProjectBundle {
	const parsed = parseProjectBundle(raw);
	if (parsed.ok) return parsed.bundle;
	const shown = parsed.issues
		.slice(0, 8)
		.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
	const more = parsed.issues.length - shown.length;
	throw new AppError(
		"BAD_REQUEST",
		`Invalid bundle: ${shown.join("; ")}${more > 0 ? ` (and ${more} more)` : ""}`,
	);
}

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** Services and stacks need a node each; every ref used must be mapped by the caller. */
function requireNodeMap(bundle: ProjectBundle, nodeMap: ReadonlyMap<string, string>): void {
	const used = sorted([
		...bundle.services.map((s) => s.nodeRef),
		...bundle.stacks.map((s) => s.nodeRef),
	]);
	const missing = used.filter((ref) => !nodeMap.has(ref));
	if (missing.length > 0) {
		throw new AppError(
			"BAD_REQUEST",
			`Choose a node for: ${missing.join(", ")}. Every node the bundle uses must be mapped.`,
		);
	}
}

const importHash = (bundle: ProjectBundle, input: ImportInput): string =>
	sha256Hex(
		canonicalize({
			bundle,
			nodeMap: input.nodeMap,
			gitProviderMap: input.gitProviderMap,
			registryMap: input.registryMap,
			projectName: input.projectName ?? null,
			projectSlug: input.projectSlug ?? null,
		}),
	);

type Mapped = {
	nodes: ReadonlyMap<string, string>;
	providers: ReadonlyMap<string, typeof gitProvider.$inferSelect>;
	registries: ReadonlyMap<string, typeof registry.$inferSelect>;
};

/**
 * Resolves the caller's maps against this organization (all of it inside the import transaction, through the
 * scoped repository, so a foreign id looks like a missing one) and checks that tokens would only ever be
 * sent to their own host.
 */
async function resolveMaps(
	repo: OrgContext["repo"],
	bundle: ProjectBundle,
	input: ImportInput,
	warnings: string[],
): Promise<Mapped> {
	const nodeMap = new Map(Object.entries(input.nodeMap));
	const usedRefs = new Set([
		...bundle.services.map((s) => s.nodeRef),
		...bundle.stacks.map((s) => s.nodeRef),
	]);
	const nodeIds = sorted([...usedRefs].flatMap((ref) => nodeMap.get(ref) ?? []));
	const nodeRows = new Map(
		(nodeIds.length ? await repo.select(node, inArray(node.id, nodeIds)) : []).map((n) => [
			n.id,
			n,
		]),
	);
	const nodes = new Map<string, string>();
	for (const n of bundle.nodes) {
		const id = nodeMap.get(n.ref);
		if (id === undefined || !usedRefs.has(n.ref)) continue;
		const row = nodeRows.get(id);
		if (!row) {
			throw new AppError(
				"BAD_REQUEST",
				`The node chosen for ${n.ref} does not exist in this organization.`,
			);
		}
		if (row.status === "revoked") {
			throw new AppError("BAD_REQUEST", `The node chosen for ${n.ref} (${row.name}) is revoked.`);
		}
		if (row.runtime !== n.runtime) {
			warnings.push(
				`${n.ref} (${n.name}) ran on ${n.runtime}; the node you chose (${row.name}) runs on ${row.runtime}.`,
			);
		}
		nodes.set(n.ref, id);
	}

	const providerMap = new Map(Object.entries(input.gitProviderMap));
	const providerIds = sorted(bundle.gitProviders.flatMap((p) => providerMap.get(p.ref) ?? []));
	const providerRows = new Map(
		(providerIds.length
			? await repo.select(gitProvider, inArray(gitProvider.id, providerIds))
			: []
		).map((p) => [p.id, p]),
	);
	const providers = new Map<string, typeof gitProvider.$inferSelect>();
	for (const p of bundle.gitProviders) {
		const id = providerMap.get(p.ref);
		if (id === undefined) continue;
		const row = providerRows.get(id);
		if (!row) {
			throw new AppError(
				"BAD_REQUEST",
				`The git provider chosen for ${p.ref} does not exist in this organization.`,
			);
		}
		providers.set(p.ref, row);
	}

	const registryMap = new Map(Object.entries(input.registryMap));
	const registryIds = sorted(bundle.registries.flatMap((r) => registryMap.get(r.host) ?? []));
	const registryRows = new Map(
		(registryIds.length ? await repo.select(registry, inArray(registry.id, registryIds)) : []).map(
			(r) => [r.id, r],
		),
	);
	const registries = new Map<string, typeof registry.$inferSelect>();
	for (const r of bundle.registries) {
		const id = registryMap.get(r.host);
		if (id === undefined) continue;
		const row = registryRows.get(id);
		if (!row) {
			throw new AppError(
				"BAD_REQUEST",
				`The registry chosen for ${r.host} does not exist in this organization.`,
			);
		}
		registries.set(r.host, row);
	}

	for (const s of bundle.services) {
		const provider = s.requires.gitProviderRef
			? providers.get(s.requires.gitProviderRef)
			: undefined;
		if (
			provider &&
			s.spec.source.type === "git" &&
			!repoUrlMatchesProvider(s.spec.source.repoUrl, provider)
		) {
			throw new AppError(
				"BAD_REQUEST",
				`Service ${s.name}: the repository is not on the host of git provider ${provider.name}, so its token cannot be used.`,
			);
		}
		const reg = s.requires.registryHost ? registries.get(s.requires.registryHost) : undefined;
		if (
			reg &&
			s.spec.source.type === "image" &&
			!registryMatchesImage(reg.host, s.spec.source.image)
		) {
			throw new AppError(
				"BAD_REQUEST",
				`Service ${s.name}: the image is not on the host of registry ${reg.name}, so its credentials cannot be used.`,
			);
		}
	}
	for (const st of bundle.stacks) {
		const provider = st.requires.gitProviderRef
			? providers.get(st.requires.gitProviderRef)
			: undefined;
		if (provider && st.git && !repoUrlMatchesProvider(st.git.repoUrl, provider)) {
			throw new AppError(
				"BAD_REQUEST",
				`Stack ${st.name}: the repository is not on the host of git provider ${provider.name}, so its token cannot be used.`,
			);
		}
	}
	return { nodes, providers, registries };
}

/** Everything that is created, in one transaction. Throws (and so rolls back) on the first problem. */
async function createAll(
	ctx: OrgContext,
	tx: Tx,
	repo: OrgContext["repo"],
	bundle: ProjectBundle,
	input: ImportInput,
): Promise<z.infer<typeof StoredResultSchema>> {
	const warnings: string[] = [];
	const mapped = await resolveMaps(repo, bundle, input, warnings);
	const envName = new Map(bundle.environments.map((e) => [e.ref, e.name]));
	for (const o of bundle.omitted) {
		warnings.push(
			`Service ${o.service} (${envName.get(o.environmentRef) ?? o.environmentRef}) was not exported because it deploys an uploaded archive, which a bundle cannot carry. Upload the source again and create it.`,
		);
	}
	const projectSlug = input.projectSlug ?? bundle.project.slug;
	if (await repo.selectOne(project, eq(project.slug, projectSlug))) {
		throw new AppError(
			"CONFLICT",
			`A project with the slug "${projectSlug}" already exists. Choose another project slug.`,
		);
	}
	const proj = await repo.insert(project, {
		id: newId("prj"),
		name: input.projectName ?? bundle.project.name,
		slug: projectSlug,
		description: bundle.project.description,
		createdBy: ctx.user.id,
	});

	// Tags: an existing tag of the organization is reused as it is, a missing one is created.
	const tagNames = bundle.tags.map((t) => t.name);
	const existingTags = new Map(
		(tagNames.length ? await repo.select(tag, inArray(tag.name, tagNames)) : []).map((t) => [
			t.name,
			t,
		]),
	);
	const tags: Array<{ id: string; name: string; created: boolean }> = [];
	for (const t of bundle.tags) {
		const existing = existingTags.get(t.name);
		const row =
			existing ?? (await repo.insert(tag, { id: newId("tag"), name: t.name, color: t.color }));
		await repo.insert(projectTag, { projectId: proj.id, tagId: row.id });
		tags.push({ id: row.id, name: row.name, created: !existing });
	}

	const policy = await getOrgPolicy(tx, ctx.org.orgId);
	const envByRef = new Map<string, typeof environment.$inferSelect>();
	for (const e of bundle.environments) {
		if (e.podSecurity === "baseline" && !policy.allowBaselineProfile) {
			throw new AppError(
				"POLICY_VIOLATION",
				`Environment ${e.name} uses the baseline pod security profile, which is disabled by policy`,
			);
		}
		envByRef.set(
			e.ref,
			await repo.insert(environment, {
				id: newId("env"),
				projectId: proj.id,
				name: e.name,
				slug: e.slug,
				podSecurity: e.podSecurity,
				createdBy: ctx.user.id,
			}),
		);
	}
	const envOf = (ref: string) => found(envByRef.get(ref), "Environment");
	const nodeOf = (ref: string) => found(mapped.nodes.get(ref), "Node");

	const stackByRef = new Map<string, string>();
	const stackSecretKeys: Array<{ environmentSlug: string; stack: string; keys: string[] }> = [];
	const stacks: Array<{ id: string; name: string; slug: string; environmentId: string }> = [];
	for (const st of bundle.stacks) {
		const env = envOf(st.environmentRef);
		const provider = st.requires.gitProviderRef
			? mapped.providers.get(st.requires.gitProviderRef)
			: undefined;
		const git = st.sourceKind === "git" && st.git && provider ? st.git : undefined;
		if (st.sourceKind === "git" && !git) {
			warnings.push(
				`Stack ${st.name}: no git provider was chosen, so it is imported as a pasted compose file and no longer follows its repository.`,
			);
		}
		// A bundle is untrusted: its `.env` is cleaned again so a hand-edited file cannot smuggle credentials in.
		const env2 = redactDotenv(st.envText);
		const keys = sorted([...st.secretKeys, ...env2.secretKeys]);
		if (keys.length > 0) stackSecretKeys.push({ environmentSlug: env.slug, stack: st.slug, keys });
		const id = newId("stk");
		await repo.insert(composeStack, {
			id,
			environmentId: env.id,
			name: st.name,
			slug: st.slug,
			sourceKind: git ? "git" : "paste",
			git: git && provider ? { gitProviderId: provider.id, ...git } : null,
			yaml: st.yaml,
			envText: toEnvelope(ctx.deps.keyring.encrypt(env2.text, stackEnvAad(id))),
			nodeId: nodeOf(st.nodeRef),
			namePrefix: st.namePrefix,
			managedSecrets: [],
			createdBy: ctx.user.id,
		});
		stackByRef.set(st.ref, id);
		stacks.push({ id, name: st.name, slug: st.slug, environmentId: env.id });
	}

	const secretsToCreate = new Map<
		string,
		{ environmentId: string; environmentSlug: string; name: string }
	>();
	const addSecret = (environmentRef: string, name: string) => {
		const env = envOf(environmentRef);
		secretsToCreate.set(`${env.id}/${name}`, {
			environmentId: env.id,
			environmentSlug: env.slug,
			name,
		});
	};
	for (const s of bundle.secrets) addSecret(s.environmentRef, s.name);

	const databases = new Set(
		bundle.services.flatMap((s) => (s.spec.database ? [`${s.environmentRef}/${s.name}`] : [])),
	);
	for (const s of bundle.services) {
		for (const link of s.spec.databaseLinks) {
			if (!databases.has(`${s.environmentRef}/${link.service}`)) {
				throw new AppError(
					"BAD_REQUEST",
					`Service ${s.name} links to the database ${link.service}, which is not in the bundle.`,
				);
			}
		}
	}

	const services: Array<{
		id: string;
		name: string;
		environmentId: string;
		environmentSlug: string;
	}> = [];
	for (const s of bundle.services) {
		const env = envOf(s.environmentRef);
		const provider = s.requires.gitProviderRef
			? mapped.providers.get(s.requires.gitProviderRef)
			: undefined;
		const reg = s.requires.registryHost
			? mapped.registries.get(s.requires.registryHost)
			: undefined;
		if (s.requires.gitProviderRef && !provider) {
			warnings.push(
				`Service ${s.name}: no git provider was chosen, so a private repository cannot be cloned until you attach one.`,
			);
		}
		if (s.requires.registryHost && !reg) {
			warnings.push(
				`Service ${s.name}: no registry was chosen for ${s.requires.registryHost}, so the image is pulled without credentials.`,
			);
		}
		for (const host of s.requires.certificateHosts) {
			warnings.push(
				`Service ${s.name}: ${host} used an uploaded certificate; certificates are not imported, attach one again.`,
			);
		}
		const source: Source =
			s.spec.source.type === "image"
				? { ...s.spec.source, ...(reg ? { registryId: reg.id } : {}) }
				: { ...s.spec.source, ...(provider ? { gitProviderId: provider.id } : {}) };
		const spec: ServiceSpecInput = { ...s.spec, source, nodeId: nodeOf(s.nodeRef) };
		// Policy is evaluated for this service like any other; the secrets it names do not exist yet and are not created.
		// A linked database may be created later in the bundle, so its existence is checked above against the bundle.
		const created = await provisionService(ctx, tx, repo, {
			environmentId: env.id,
			name: s.name,
			spec,
			note: `Imported from project ${bundle.project.slug}`,
			allowMissingSecrets: true,
			allowMissingDatabases: true,
		});
		const stackId = s.stackRef ? stackByRef.get(s.stackRef) : undefined;
		if (stackId) await repo.update(service, { stackId }, eq(service.id, created.id));
		for (const name of specSecretNames(s.spec)) addSecret(s.environmentRef, name);
		services.push({
			id: created.id,
			name: s.name,
			environmentId: env.id,
			environmentSlug: env.slug,
		});
	}

	return {
		project: { id: proj.id, name: proj.name, slug: proj.slug },
		environments: [...envByRef.values()].map((e) => ({ id: e.id, name: e.name, slug: e.slug })),
		services,
		stacks,
		tags,
		secretsToCreate: [...secretsToCreate.values()].sort(
			(a, b) => a.environmentSlug.localeCompare(b.environmentSlug) || a.name.localeCompare(b.name),
		),
		redactedValues: bundle.redactedValues.map((r) => ({
			environmentSlug: envOf(r.environmentRef).slug,
			service: r.service,
			field: r.field,
			key: r.key,
		})),
		stackSecretKeys,
		warnings,
	};
}

/**
 * Creates the project, its tags, environments, stacks and services in one transaction, or nothing at all.
 * Never creates a secret, never deploys. Repeating the request with the same idempotency key answers with
 * the first result; the same key with another payload is a conflict.
 */
export async function importProject(ctx: OrgContext, input: ImportInput): Promise<ImportResult> {
	for (const needed of ["environment:create", "service:create"] as const) {
		if (!ctx.perms.has(needed))
			throw new AppError("FORBIDDEN", "You do not have permission to do this");
	}
	const bundle = parseBundleOrThrow(input.bundle);
	requireNodeMap(bundle, new Map(Object.entries(input.nodeMap)));
	const hash = importHash(bundle, input);

	const replay = (stored: StoredImport): ImportResult => {
		if (stored.requestHash !== hash) {
			throw new AppError("CONFLICT", "This idempotency key was used for a different request");
		}
		if (stored.state !== "done" || !stored.result) {
			throw new AppError("CONFLICT", "A request with this idempotency key is already running");
		}
		return { ...stored.result, replayed: true };
	};
	const earlier = await readStored(ctx, input.idempotencyKey);
	if (earlier) return replay(earlier);

	try {
		const result = await ctx.withTx(async (tx, repo) => {
			if (!(await claimKey(ctx, tx, input.idempotencyKey, hash))) {
				throw new AppError("CONFLICT", "A request with this idempotency key is already running");
			}
			const created = await createAll(ctx, tx, repo, bundle, input);
			await tx
				.update(instanceSetting)
				.set({
					value: { requestHash: hash, state: "done", result: created } satisfies StoredImport,
					updatedAt: new Date(),
				})
				.where(
					and(
						eq(instanceSetting.organizationId, ctx.org.orgId),
						eq(instanceSetting.key, IDEMPOTENCY_PREFIX + input.idempotencyKey),
					),
				);
			await audit.record(
				ctx,
				{
					action: "project.import",
					resourceType: "project",
					resourceId: created.project.id,
					resourceName: created.project.name,
					metadata: {
						slug: created.project.slug,
						environments: created.environments.length,
						services: created.services.length,
						stacks: created.stacks.length,
						tags: created.tags.length,
						secretsToCreate: created.secretsToCreate.length,
						serviceNames: created.services.map((s) => s.name),
					},
				},
				tx,
			);
			return created;
		});
		return { ...result, replayed: false };
	} catch (e) {
		await recordPolicyViolation(ctx, "project.import", bundle.project.slug, e);
		// Two identical requests raced: the loser sees the winner's committed result.
		if (e instanceof AppError && e.code === "CONFLICT") {
			const stored = await readStored(ctx, input.idempotencyKey);
			if (stored?.state === "done" && stored.requestHash === hash) return replay(stored);
		}
		throw e;
	}
}
