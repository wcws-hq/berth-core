import {
	type BundleIssue,
	MAX_BUNDLE_BYTES,
	type ProjectBundle,
	parseProjectBundle,
	SLUG_RE,
	specSecretNames,
} from "@wcws/shared";

/** Download name of an exported project. */
export const exportFileName = (slug: string): string => `${slug}.wcws.json`;

export const serializeBundle = (bundle: ProjectBundle): string =>
	`${JSON.stringify(bundle, null, 2)}\n`;

/** One import wizard session uses one key: a retry after a lost response replays instead of creating twice. */
export function newImportKey(random: () => string = () => crypto.randomUUID()): string {
	return `web.import.${random()}`;
}

export type BundleRead =
	| { ok: true; bundle: ProjectBundle }
	| { ok: false; message: string; issues: BundleIssue[] };

const MAX_SHOWN_ISSUES = 5;

/** Parses what the user chose or pasted. Never throws; the message is ready to show. */
export function readBundle(text: string): BundleRead {
	if (text.trim() === "") {
		return { ok: false, message: "Choose a bundle file or paste its JSON.", issues: [] };
	}
	if (new TextEncoder().encode(text).length > MAX_BUNDLE_BYTES) {
		return {
			ok: false,
			message: `This file is larger than ${MAX_BUNDLE_BYTES / (1024 * 1024)} MiB, which is more than a project bundle can be.`,
			issues: [],
		};
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ok: false, message: "This is not valid JSON.", issues: [] };
	}
	const parsed = parseProjectBundle(raw);
	if (parsed.ok) return { ok: true, bundle: parsed.bundle };
	const format =
		typeof raw === "object" && raw !== null && "format" in raw ? raw.format : undefined;
	if (format !== "wcws.project") {
		return {
			ok: false,
			message: "This is not a Berth project bundle. Export one from a project page.",
			issues: [],
		};
	}
	return {
		ok: false,
		message: "The bundle is not valid.",
		issues: parsed.issues.slice(0, MAX_SHOWN_ISSUES),
	};
}

export interface NodeNeed {
	ref: string;
	name: string;
	runtime: "docker" | "kubernetes";
	services: number;
	stacks: number;
}

/** The nodes the bundle actually places something on, in bundle order. Unused ones need no mapping. */
export function nodeNeeds(bundle: ProjectBundle): NodeNeed[] {
	return bundle.nodes
		.map((n) => ({
			ref: n.ref,
			name: n.name,
			runtime: n.runtime,
			services: bundle.services.filter((s) => s.nodeRef === n.ref).length,
			stacks: bundle.stacks.filter((s) => s.nodeRef === n.ref).length,
		}))
		.filter((n) => n.services + n.stacks > 0);
}

export interface ProviderNeed {
	ref: string;
	name: string;
	kind: string;
	/** Services and stacks that clone through it. */
	uses: number;
}

export function providerNeeds(bundle: ProjectBundle): ProviderNeed[] {
	return bundle.gitProviders
		.map((p) => ({
			ref: p.ref,
			name: p.name,
			kind: p.kind,
			uses:
				bundle.services.filter((s) => s.requires.gitProviderRef === p.ref).length +
				bundle.stacks.filter((s) => s.requires.gitProviderRef === p.ref).length,
		}))
		.filter((p) => p.uses > 0);
}

export interface RegistryNeed {
	host: string;
	uses: number;
}

export function registryNeeds(bundle: ProjectBundle): RegistryNeed[] {
	return bundle.registries
		.map((r) => ({
			host: r.host,
			uses: bundle.services.filter((s) => s.requires.registryHost === r.host).length,
		}))
		.filter((r) => r.uses > 0);
}

/** Choices of the mapping step, keyed by bundle ref (nodes, providers) or host (registries). An empty id means unmapped. */
export interface ImportMapping {
	nodes: Record<string, string>;
	gitProviders: Record<string, string>;
	registries: Record<string, string>;
}

export const EMPTY_MAPPING: ImportMapping = { nodes: {}, gitProviders: {}, registries: {} };

interface NodeChoice {
	id: string;
	name: string;
	runtime: string;
	status: string;
}

/**
 * Pre-fills the node mapping so the common cases need no clicks: a node with the same name, else the
 * only usable node of the same runtime. Revoked nodes are never suggested.
 */
export function suggestNodeMap(
	needs: readonly NodeNeed[],
	nodes: readonly NodeChoice[],
): Record<string, string> {
	const usable = nodes.filter((n) => n.status !== "revoked");
	const out: Record<string, string> = {};
	for (const need of needs) {
		const byName = usable.find((n) => n.name === need.name);
		const sameRuntime = usable.filter((n) => n.runtime === need.runtime);
		const pick = byName ?? (sameRuntime.length === 1 ? sameRuntime[0] : undefined);
		if (pick) out[need.ref] = pick.id;
	}
	return out;
}

/** Registries match by host, providers by name and kind. Anything else is left for the user. */
export function suggestIntegrationMap(
	providers: readonly ProviderNeed[],
	registries: readonly RegistryNeed[],
	available: {
		providers: readonly { id: string; name: string; kind: string }[];
		registries: readonly { id: string; host: string }[];
	},
): Pick<ImportMapping, "gitProviders" | "registries"> {
	const gitProviders: Record<string, string> = {};
	for (const need of providers) {
		const hit = available.providers.find((p) => p.name === need.name && p.kind === need.kind);
		if (hit) gitProviders[need.ref] = hit.id;
	}
	const mapped: Record<string, string> = {};
	for (const need of registries) {
		const hit = available.registries.find((r) => r.host === need.host);
		if (hit) mapped[need.host] = hit.id;
	}
	return { gitProviders, registries: mapped };
}

/** Node refs still without a node. The wizard blocks on these; the server refuses them too. */
export function unmappedNodes(needs: readonly NodeNeed[], mapping: ImportMapping): string[] {
	return needs.filter((n) => !mapping.nodes[n.ref]).map((n) => n.ref);
}

export interface ImportOptions {
	projectName: string;
	projectSlug: string;
}

export function defaultOptions(bundle: ProjectBundle): ImportOptions {
	return { projectName: bundle.project.name, projectSlug: bundle.project.slug };
}

export type OptionErrors = Partial<Record<keyof ImportOptions, string>>;

export function validateOptions(options: ImportOptions): OptionErrors {
	const errors: OptionErrors = {};
	const name = options.projectName.trim();
	if (name === "") errors.projectName = "Give the project a name.";
	else if (name.length > 80) errors.projectName = "Use at most 80 characters.";
	if (!SLUG_RE.test(options.projectSlug)) {
		errors.projectSlug = "Lowercase letters, digits and dashes, 1 to 48 characters.";
	}
	return errors;
}

/** The request for `project.import`: only the mapping entries the bundle needs, and no empty choices. */
export function buildImportRequest(
	bundle: ProjectBundle,
	mapping: ImportMapping,
	options: ImportOptions,
	idempotencyKey: string,
) {
	const pick = (wanted: readonly string[], from: Record<string, string>) =>
		Object.fromEntries(
			wanted.flatMap((key) => {
				const id = from[key];
				return id ? [[key, id] as const] : [];
			}),
		);
	return {
		bundle,
		nodeMap: pick(
			nodeNeeds(bundle).map((n) => n.ref),
			mapping.nodes,
		),
		gitProviderMap: pick(
			providerNeeds(bundle).map((p) => p.ref),
			mapping.gitProviders,
		),
		registryMap: pick(
			registryNeeds(bundle).map((r) => r.host),
			mapping.registries,
		),
		projectName: options.projectName.trim(),
		projectSlug: options.projectSlug,
		idempotencyKey,
	};
}

export interface BundleCounts {
	environments: number;
	services: number;
	stacks: number;
	tags: number;
	secrets: number;
}

/** Secret names the services refer to (plus the ones the bundle lists), which the import will not create. */
export function secretsByEnvironment(
	bundle: ProjectBundle,
): Array<{ slug: string; name: string; secrets: string[] }> {
	return bundle.environments.map((env) => {
		const names = new Set(
			bundle.secrets.filter((s) => s.environmentRef === env.ref).map((s) => s.name),
		);
		for (const s of bundle.services) {
			if (s.environmentRef !== env.ref) continue;
			for (const n of specSecretNames(s.spec)) names.add(n);
		}
		return { slug: env.slug, name: env.name, secrets: [...names].sort() };
	});
}

export interface LeftOutVariable {
	environmentSlug: string;
	service: string;
	field: "env" | "build.args";
	key: string;
}

/** Variables the exporter dropped because they looked like credentials (keys only). */
export function leftOutVariables(bundle: ProjectBundle): LeftOutVariable[] {
	return bundle.redactedValues.flatMap((r) => {
		const env = bundle.environments.find((e) => e.ref === r.environmentRef);
		return env
			? [{ environmentSlug: env.slug, service: r.service, field: r.field, key: r.key }]
			: [];
	});
}

export function bundleCounts(bundle: ProjectBundle): BundleCounts {
	return {
		environments: bundle.environments.length,
		services: bundle.services.length,
		stacks: bundle.stacks.length,
		tags: bundle.tags.length,
		secrets: secretsByEnvironment(bundle).reduce((n, e) => n + e.secrets.length, 0),
	};
}

/** What the user should know before importing, from the bundle and the choices made so far. */
export function reviewNotes(
	bundle: ProjectBundle,
	mapping: ImportMapping,
	nodes: readonly NodeChoice[],
): string[] {
	const notes: string[] = [];
	for (const need of nodeNeeds(bundle)) {
		const chosen = nodes.find((n) => n.id === mapping.nodes[need.ref]);
		if (chosen && chosen.runtime !== need.runtime) {
			notes.push(`${need.name} ran on ${need.runtime}; ${chosen.name} runs on ${chosen.runtime}.`);
		}
	}
	for (const p of providerNeeds(bundle)) {
		if (!mapping.gitProviders[p.ref]) {
			notes.push(
				`No git provider chosen for ${p.name}: private repositories cannot be cloned until you attach one.`,
			);
		}
	}
	for (const r of registryNeeds(bundle)) {
		if (!mapping.registries[r.host]) {
			notes.push(`No registry chosen for ${r.host}: images are pulled without credentials.`);
		}
	}
	for (const s of bundle.services) {
		for (const host of s.requires.certificateHosts) {
			notes.push(
				`${s.name}: ${host} used an uploaded certificate. Certificates are not exported; attach one again.`,
			);
		}
	}
	for (const st of bundle.stacks) {
		if (st.sourceKind === "git" && !st.requires.gitProviderRef) {
			notes.push(
				`${st.name}: its git provider is unknown, it is imported as a pasted compose file.`,
			);
		}
		if (st.secretKeys.length > 0) {
			notes.push(
				`${st.name}: set ${st.secretKeys.join(", ")} in the stack environment after the import.`,
			);
		}
	}
	return notes;
}

/** Where the secrets of an environment are created (the secrets page reads `project` and `env`). */
export const secretsLink = (projectId: string, environmentId: string): string =>
	`/secrets?project=${encodeURIComponent(projectId)}&env=${encodeURIComponent(environmentId)}`;
