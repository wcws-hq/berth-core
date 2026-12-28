import { z } from "zod";
import { RuntimeKindSchema } from "./enums";
import { ENV_KEY_RE, hostname, SECRET_NAME_RE, slug, WILDCARD_HOSTNAME_RE } from "./patterns";
import { GitSourceSchema, refineServiceSpec, ServiceSpecObjectSchema } from "./spec";
import { MAX_TAGS_PER_PROJECT, TagColorSchema, TagNameSchema } from "./tags";

const wildcardHostname = z
	.string()
	.toLowerCase()
	.regex(WILDCARD_HOSTNAME_RE, "must be a wildcard hostname");

/**
 * The portable description of a project (`project.export` / `project.import`). It carries structure only:
 * never a secret value, a token, an id of this installation, a schedule, a deployment or a certificate.
 * Everything that points at something installation-specific (nodes, git providers, registries,
 * certificates) is replaced by a bundle-local reference the importer must map.
 */
export const BUNDLE_FORMAT = "wcws.project";
export const BUNDLE_VERSION = 1;
/** Fits the 4 MiB HTTP body limit of the API together with the request envelope. */
export const MAX_BUNDLE_BYTES = 3 * 1024 * 1024;
const MAX_BUNDLE_ENVIRONMENTS = 32;
const MAX_BUNDLE_NODES = 64;
export const MAX_BUNDLE_SERVICES = 256;
const MAX_BUNDLE_STACKS = 64;
const MAX_BUNDLE_SECRETS = 2048;
const MAX_BUNDLE_PROVIDERS = 32;
const MAX_BUNDLE_REGISTRIES = 32;
const MAX_BUNDLE_YAML_BYTES = 512 * 1024;
const MAX_BUNDLE_ENV_TEXT_BYTES = 64 * 1024;
const MAX_DEPTH = 40;
const MAX_ISSUES = 25;
/** Keys that could reach the prototype of a plain object; never legitimate in a bundle. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Bundle-local name of a node, git provider or stack: `node-1`, `git-2`. */
const Ref = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/, "lowercase letters, digits and dashes");
const DisplayName = z.string().trim().min(1).max(80);
const SecretName = z.string().regex(SECRET_NAME_RE);

/** A spec without the node (it is `nodeRef` of the service entry). */
const SpecWithoutNode = ServiceSpecObjectSchema.omit({ nodeId: true }).superRefine(
	refineServiceSpec,
);
type BundleSpec = z.infer<typeof SpecWithoutNode>;

type Path = ReadonlyArray<string | number>;

/** Paths of keys present in `input` but dropped from `output` (a zod object silently strips unknown keys). */
function droppedKeys(input: unknown, output: unknown, path: Path, found: string[]): void {
	if (found.length >= MAX_ISSUES) return;
	if (Array.isArray(input)) {
		if (!Array.isArray(output)) return;
		input.forEach((item, i) => {
			droppedKeys(item, output[i], [...path, i], found);
		});
		return;
	}
	if (typeof input !== "object" || input === null) return;
	if (typeof output !== "object" || output === null || Array.isArray(output)) return;
	for (const key of Object.keys(input)) {
		if (!Object.hasOwn(output, key)) found.push([...path, key].join("."));
		else
			droppedKeys(
				(input as Record<string, unknown>)[key],
				(output as Record<string, unknown>)[key],
				[...path, key],
				found,
			);
	}
}

/**
 * A service spec as the exporter writes it. Unknown keys are rejected (not silently dropped) and the
 * installation-specific references must be absent: ids inside a bundle are never trusted.
 */
const BundleSpecSchema = z.unknown().transform((raw, ctx): BundleSpec => {
	const parsed = SpecWithoutNode.safeParse(raw);
	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
		}
		return z.NEVER;
	}
	const unknownKeys: string[] = [];
	droppedKeys(raw, parsed.data, [], unknownKeys);
	for (const key of unknownKeys) {
		ctx.addIssue({ code: "custom", message: "unknown key", path: key.split(".") });
	}
	const spec = parsed.data;
	const forbidden: Array<[string, boolean]> = [
		["source.registryId", spec.source.type === "image" && spec.source.registryId !== undefined],
		["source.gitProviderId", spec.source.type === "git" && spec.source.gitProviderId !== undefined],
		...spec.domains.map((d, i): [string, boolean] => [
			`domains.${i}.certificateId`,
			d.certificateId !== undefined,
		]),
		...spec.domains.map((d, i): [string, boolean] => [
			`domains.${i}.dnsProviderId`,
			d.dnsProviderId !== undefined,
		]),
	];
	for (const [path, present] of forbidden) {
		if (present) {
			ctx.addIssue({
				code: "custom",
				message: "installation ids are not allowed in a bundle (use the requires block)",
				path: path.split("."),
			});
		}
	}
	if (spec.source.type === "upload") {
		ctx.addIssue({
			code: "custom",
			message: "an uploaded archive cannot be part of a bundle",
			path: ["source"],
		});
	}
	return spec;
});

const BundleStackGit = z.strictObject({
	repoUrl: GitSourceSchema.shape.repoUrl,
	ref: z.string().min(1).max(255),
	composePath: z
		.string()
		.min(1)
		.max(255)
		.refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), "must be a relative path"),
});

const BundleService = z.strictObject({
	environmentRef: Ref,
	name: slug,
	kind: z.enum(["app", "database"]),
	nodeRef: Ref,
	spec: BundleSpecSchema,
	stackRef: Ref.optional(),
	/** What the exporter removed from the spec; the importer maps it or warns. */
	requires: z.strictObject({
		gitProviderRef: Ref.optional(),
		registryHost: z.string().min(1).max(255).optional(),
		/**
		 * Domains that used an organization certificate or DNS provider; neither is ever exported. A wildcard domain cannot
		 * exist without one of them, so it is left out of the spec and only listed here (`*.apps.example.com`).
		 */
		certificateHosts: z
			.array(z.union([hostname, wildcardHostname]))
			.max(32)
			.default([]),
	}),
});

const BundleStack = z.strictObject({
	ref: Ref,
	environmentRef: Ref,
	name: DisplayName,
	slug,
	sourceKind: z.enum(["paste", "git"]),
	git: BundleStackGit.optional(),
	yaml: z.string().min(1).max(MAX_BUNDLE_YAML_BYTES),
	/** The stack `.env` with every credential-looking entry removed. */
	envText: z.string().max(MAX_BUNDLE_ENV_TEXT_BYTES),
	/** Keys of the removed entries; they must be set again after the import. */
	secretKeys: z.array(z.string().regex(ENV_KEY_RE)).max(256),
	nodeRef: Ref,
	namePrefix: slug.nullable(),
	requires: z.strictObject({ gitProviderRef: Ref.optional() }),
});

const BundleBase = z.strictObject({
	format: z.literal(BUNDLE_FORMAT),
	version: z.literal(BUNDLE_VERSION),
	project: z.strictObject({
		name: DisplayName,
		slug,
		description: z.string().max(500),
	}),
	tags: z
		.array(z.strictObject({ name: TagNameSchema, color: TagColorSchema }))
		.max(MAX_TAGS_PER_PROJECT),
	environments: z
		.array(
			z.strictObject({
				ref: Ref,
				name: DisplayName,
				slug,
				podSecurity: z.enum(["restricted", "baseline"]),
			}),
		)
		.max(MAX_BUNDLE_ENVIRONMENTS),
	nodes: z
		.array(
			z.strictObject({ ref: Ref, name: z.string().min(1).max(128), runtime: RuntimeKindSchema }),
		)
		.max(MAX_BUNDLE_NODES),
	gitProviders: z
		.array(
			z.strictObject({
				ref: Ref,
				name: z.string().min(1).max(128),
				kind: z.string().min(1).max(32),
				baseUrl: z.string().max(255).nullable(),
			}),
		)
		.max(MAX_BUNDLE_PROVIDERS),
	registries: z
		.array(z.strictObject({ host: z.string().min(1).max(255) }))
		.max(MAX_BUNDLE_REGISTRIES),
	services: z.array(BundleService).max(MAX_BUNDLE_SERVICES),
	/** Names only. The importer never creates them; the user supplies the values afterwards. */
	secrets: z
		.array(z.strictObject({ environmentRef: Ref, name: SecretName }))
		.max(MAX_BUNDLE_SECRETS),
	/** Plain variables the exporter left out because they look like credentials. Keys only, never values. */
	redactedValues: z
		.array(
			z.strictObject({
				environmentRef: Ref,
				service: slug,
				field: z.enum(["env", "build.args"]),
				key: z.string().regex(ENV_KEY_RE),
			}),
		)
		.max(MAX_BUNDLE_SECRETS)
		.default([]),
	stacks: z.array(BundleStack).max(MAX_BUNDLE_STACKS),
	/** Services the exporter left out because they cannot travel in a bundle; the importer warns about each. */
	omitted: z
		.array(
			z.strictObject({
				environmentRef: Ref,
				service: slug,
				reason: z.literal("upload_source"),
			}),
		)
		.max(MAX_BUNDLE_SERVICES)
		.default([]),
});

/** Registers `key` in `seen`; reports a duplicate at `path`. */
function unique(
	seen: Set<string>,
	key: string,
	path: Path,
	what: string,
	ctx: z.RefinementCtx,
): void {
	if (seen.has(key)) {
		ctx.addIssue({ code: "custom", message: `duplicate ${what} "${key}"`, path: [...path] });
	}
	seen.add(key);
}

const ProjectBundleSchema = BundleBase.superRefine((b, ctx) => {
	const bad = (path: Path, message: string) =>
		ctx.addIssue({ code: "custom", message, path: [...path] });
	const environments = new Set<string>();
	const envSlugs = new Set<string>();
	b.environments.forEach((e, i) => {
		unique(environments, e.ref, ["environments", i, "ref"], "environment ref", ctx);
		unique(envSlugs, e.slug, ["environments", i, "slug"], "environment slug", ctx);
	});
	const nodes = new Set<string>();
	b.nodes.forEach((n, i) => {
		unique(nodes, n.ref, ["nodes", i, "ref"], "node ref", ctx);
	});
	const providers = new Set<string>();
	b.gitProviders.forEach((p, i) => {
		unique(providers, p.ref, ["gitProviders", i, "ref"], "git provider ref", ctx);
	});
	const registries = new Set<string>();
	b.registries.forEach((r, i) => {
		unique(registries, r.host, ["registries", i, "host"], "registry host", ctx);
	});

	const stackEnv = new Map<string, string>();
	const stackSlugs = new Set<string>();
	b.stacks.forEach((s, i) => {
		const at = ["stacks", i] as const;
		if (stackEnv.has(s.ref)) bad([...at, "ref"], `duplicate stack ref "${s.ref}"`);
		stackEnv.set(s.ref, s.environmentRef);
		unique(stackSlugs, `${s.environmentRef}/${s.slug}`, [...at, "slug"], "stack slug", ctx);
		if (!environments.has(s.environmentRef))
			bad([...at, "environmentRef"], "unknown environment ref");
		if (!nodes.has(s.nodeRef)) bad([...at, "nodeRef"], "unknown node ref");
		if (s.sourceKind === "git" && !s.git) bad([...at, "git"], "a git stack needs its git source");
		if (s.sourceKind === "paste" && s.git) bad([...at, "git"], "a pasted stack has no git source");
		const provider = s.requires.gitProviderRef;
		if (provider !== undefined && !providers.has(provider)) {
			bad([...at, "requires", "gitProviderRef"], "unknown git provider ref");
		}
		if (provider !== undefined && !s.git) {
			bad([...at, "requires", "gitProviderRef"], "only a git stack uses a git provider");
		}
	});

	const names = new Set<string>();
	b.services.forEach((s, i) => {
		const at = ["services", i] as const;
		unique(names, `${s.environmentRef}/${s.name}`, [...at, "name"], "service name", ctx);
		if (!environments.has(s.environmentRef))
			bad([...at, "environmentRef"], "unknown environment ref");
		if (!nodes.has(s.nodeRef)) bad([...at, "nodeRef"], "unknown node ref");
		if (s.kind !== (s.spec.database ? "database" : "app")) {
			bad([...at, "kind"], "kind does not match the spec");
		}
		if (s.stackRef !== undefined) {
			const owner = stackEnv.get(s.stackRef);
			if (owner === undefined) bad([...at, "stackRef"], "unknown stack ref");
			else if (owner !== s.environmentRef) {
				bad([...at, "stackRef"], "the stack is in another environment");
			}
		}
		const { gitProviderRef, registryHost } = s.requires;
		if (gitProviderRef !== undefined) {
			if (!providers.has(gitProviderRef)) {
				bad([...at, "requires", "gitProviderRef"], "unknown git provider ref");
			}
			if (s.spec.source.type !== "git") {
				bad([...at, "requires", "gitProviderRef"], "only a git source uses a git provider");
			}
		}
		if (registryHost !== undefined) {
			if (!registries.has(registryHost)) {
				bad([...at, "requires", "registryHost"], "unknown registry host");
			}
			if (s.spec.source.type !== "image") {
				bad([...at, "requires", "registryHost"], "only an image source uses a registry");
			}
		}
	});

	const secrets = new Set<string>();
	b.secrets.forEach((s, i) => {
		unique(secrets, `${s.environmentRef}/${s.name}`, ["secrets", i, "name"], "secret", ctx);
		if (!environments.has(s.environmentRef)) {
			bad(["secrets", i, "environmentRef"], "unknown environment ref");
		}
	});

	const serviceKeys = new Set(b.services.map((s) => `${s.environmentRef}/${s.name}`));
	b.omitted.forEach((o, i) => {
		if (!environments.has(o.environmentRef)) {
			bad(["omitted", i, "environmentRef"], "unknown environment ref");
		}
	});
	b.redactedValues.forEach((r, i) => {
		if (!environments.has(r.environmentRef)) {
			bad(["redactedValues", i, "environmentRef"], "unknown environment ref");
		} else if (!serviceKeys.has(`${r.environmentRef}/${r.service}`)) {
			bad(["redactedValues", i, "service"], "unknown service");
		}
	});
});

export type ProjectBundle = z.infer<typeof ProjectBundleSchema>;
export type BundleService = ProjectBundle["services"][number];
export type BundleStack = ProjectBundle["stacks"][number];

/** Names of the environment secrets a spec points at (env vars, basic-auth passwords, secret config files). */
export function specSecretNames(
	spec: Pick<BundleSpec, "secretEnv" | "basicAuth" | "configMounts">,
): string[] {
	const names = new Set<string>();
	for (const s of spec.secretEnv) names.add(s.secretName);
	for (const u of spec.basicAuth?.users ?? []) names.add(u.secretName);
	for (const m of spec.configMounts) {
		for (const f of m.files) if (f.secret === true) names.add(f.secretName);
	}
	return [...names];
}

export type BundleIssue = { path: string; message: string };

type BundleParse = { ok: true; bundle: ProjectBundle } | { ok: false; issues: BundleIssue[] };

const fail = (path: string, message: string): BundleParse => ({
	ok: false,
	issues: [{ path, message }],
});

/** Depth and prototype-key scan of untrusted JSON, without recursion. Returns the first problem. */
function scanShape(root: unknown): BundleIssue | null {
	const stack: Array<{ value: unknown; path: string; depth: number }> = [
		{ value: root, path: "", depth: 0 },
	];
	while (stack.length > 0) {
		const top = stack.pop();
		if (!top || typeof top.value !== "object" || top.value === null) continue;
		if (top.depth > MAX_DEPTH) return { path: top.path, message: "nested too deeply" };
		const entries: Array<[string, unknown]> = Array.isArray(top.value)
			? top.value.map((v, i): [string, unknown] => [String(i), v])
			: Object.entries(top.value);
		for (const [key, value] of entries) {
			const path = top.path === "" ? key : `${top.path}.${key}`;
			if (FORBIDDEN_KEYS.has(key)) return { path, message: `the key "${key}" is not allowed` };
			stack.push({ value, path, depth: top.depth + 1 });
		}
	}
	return null;
}

/**
 * The single entry point for an untrusted bundle (API and browser): size, shape, then the schema.
 * Every issue carries the path of the offending value.
 */
export function parseProjectBundle(raw: unknown): BundleParse {
	const shape = scanShape(raw);
	if (shape) return { ok: false, issues: [shape] };
	let json: string | undefined;
	try {
		json = JSON.stringify(raw);
	} catch {
		return fail("", "the bundle is not JSON");
	}
	if (json === undefined) return fail("", "the bundle is not JSON");
	if (new TextEncoder().encode(json).length > MAX_BUNDLE_BYTES) {
		return fail("", `the bundle is larger than ${MAX_BUNDLE_BYTES / (1024 * 1024)} MiB`);
	}
	const result = ProjectBundleSchema.safeParse(raw);
	if (result.success) return { ok: true, bundle: result.data };
	return {
		ok: false,
		issues: result.error.issues
			.slice(0, MAX_ISSUES)
			.map((i) => ({ path: i.path.join("."), message: i.message })),
	};
}
