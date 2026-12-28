import {
	CONFIG_MOUNTS_MAX_BYTES,
	evaluateServiceSpecPolicy,
	type ServiceSpec,
	type ServiceSpecInput,
	ServiceSpecSchema,
	SLUG_RE,
} from "@wcws/shared";
import { parse as parseYaml } from "yaml";
import {
	envToEntries,
	IGNORED_KEYS,
	parseDependsOn,
	parseHealth,
	parsePorts,
	parseUser,
	parseVolumes,
	serviceKeyIssues,
	toArgv,
	UNSUPPORTED_REASONS,
} from "./compose";
import { composeBuildSource } from "./compose-build";
import { type ConfigMountDraft, extractConfigMounts } from "./config-files";
import {
	type Context,
	type Dict,
	interpolateOrThrow,
	isDict,
	rewriteHosts,
	unsupported,
} from "./context";
import { TemplateDefinitionError, UnsupportedConstructError } from "./errors";
import { createByteSource, systemRandom } from "./helpers";
import { imageProfile, requiresRoot } from "./images";
import type { Resolved } from "./interpolate";
import { resolveTemplateConfig } from "./resolve";
import { CONTENT_CREDENTIALS, isSecretEntry } from "./secret-entry";
import type {
	InstantiatedService,
	InstantiatedTemplate,
	InstantiateOptions,
	TemplateSource,
} from "./types";

function sanitizeSecretName(raw: string): string {
	const clean = raw.replace(/[^A-Za-z0-9_.-]/g, "_");
	if (clean.length <= 128) return clean;
	return `${clean.slice(0, 119)}-${shortDigest(clean)}`;
}

function shortDigest(input: string): string {
	let h = 0x811c9dc5;
	for (const ch of input) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
	return h.toString(16).padStart(8, "0");
}

export function serviceNameFor(original: string, prefix: string | undefined): string {
	const base = original.toLowerCase().replace(/[_.]/g, "-");
	return prefix ? `${prefix}-${base}` : base;
}

function addSecret(ctx: Context, name: string, value: string): void {
	const existing = ctx.secrets.get(name);
	if (existing !== undefined && existing !== value) {
		throw new TemplateDefinitionError(
			ctx.def.id,
			`two different values map to the secret name "${name}"; give the variables distinct names`,
		);
	}
	ctx.secrets.set(name, value);
}

function secretNameFor(ctx: Context, service: string, key: string, origin: string | null): string {
	const base = `${ctx.opts.projectSlug}-${ctx.instance}`;
	if (origin?.startsWith("var:")) return sanitizeSecretName(`${base}-${origin.slice(4)}`);
	if (origin?.startsWith("env:")) return sanitizeSecretName(`${base}-${origin.slice(4)}`);
	return sanitizeSecretName(`${base}-${service}-${key}`);
}

/** Orders services so every dependency comes first; throws on a cycle. */
export function orderByDependencies(
	ctx: Context,
	services: InstantiatedService[],
): InstantiatedService[] {
	const done = new Set<string>();
	const out: InstantiatedService[] = [];
	const remaining = [...services];
	while (remaining.length > 0) {
		const idx = remaining.findIndex((s) => s.dependsOn.every((d) => done.has(d)));
		const next = remaining[idx];
		if (idx === -1 || !next) {
			throw new TemplateDefinitionError(
				ctx.def.id,
				`services have circular dependencies: ${remaining.map((s) => s.name).join(", ")}`,
			);
		}
		remaining.splice(idx, 1);
		done.add(next.name);
		out.push(next);
	}
	return out;
}

export function convertService(
	ctx: Context,
	original: string,
	raw: unknown,
	declaredVolumes: Set<string>,
	/** The caller already ran `serviceKeyIssues` (a stack reports all of them, then keeps looking for more). */
	keysChecked = false,
): InstantiatedService {
	const name = ctx.nameMap.get(original) ?? original;
	if (!isDict(raw)) unsupported(ctx, original, "service definition must be a map");
	const def = raw as Dict;
	if (!keysChecked) {
		const keyIssues = serviceKeyIssues(def, ctx.compose !== undefined);
		for (const issue of keyIssues) {
			if (issue.severity === "warning")
				ctx.notes.push(`${name}: ${issue.key} is ignored: ${issue.reason}`);
		}
		const blocking = keyIssues.find((i) => i.severity === "error");
		if (blocking) unsupported(ctx, `${original}.${blocking.key}`, blocking.reason);
	}
	if (ctx.compose) {
		for (const key of Object.keys(def).filter((k) => IGNORED_KEYS.has(k))) {
			ctx.notes.push(`${name}: ${key} is ignored, the platform manages it`);
		}
	}
	if (def.restart === "no") {
		unsupported(
			ctx,
			`${original}.restart`,
			'restart "no" marks a one-shot job; only long-running services are supported',
		);
	}
	const built = ctx.compose !== undefined && def.build !== undefined;
	if (!built && typeof def.image !== "string") {
		unsupported(ctx, `${original}.image`, "an image is required");
	}
	const image =
		typeof def.image === "string"
			? interpolateOrThrow(ctx, def.image, `${original}.image`).text
			: "";
	if (built && image !== "") {
		ctx.notes.push(
			`${name}: image ${image} is only a tag name here, the image is built from the repository`,
		);
	}
	const rootReason = built ? null : requiresRoot(image);
	if (rootReason) unsupported(ctx, `${original}.image`, `${image}: ${rootReason}`);

	let envList: Array<{ key: string; value: Resolved }> = [];
	if (def.env_file !== undefined) {
		const files = Array.isArray(def.env_file) ? def.env_file : [def.env_file];
		for (const f of files) {
			const path = isDict(f) ? f.path : f;
			if (path !== ".env" && !(ctx.compose && path === "./.env"))
				unsupported(
					ctx,
					`${original}.env_file`,
					`only the generated .env file is supported, got "${String(path)}"`,
				);
		}
		envList = ctx.envFile.map((e) => ({
			key: e.key,
			value: { ...e.value, origin: e.value.origin ?? `env:${e.key}` },
		}));
	}
	envList.push(...envToEntries(ctx, original, def.environment));

	const env: Record<string, string> = {};
	const secretEnv: Array<{ name: string; secretName: string }> = [];
	const finalEnv = new Map<string, Resolved>();
	for (const { key, value } of envList) {
		const text = rewriteHosts(ctx, key, value.text);
		finalEnv.set(key, { ...value, text, origin: text === value.text ? value.origin : null });
	}
	for (const [key, value] of finalEnv) {
		if (isSecretEntry(key, value)) {
			const secretName = secretNameFor(ctx, name, key, value.origin);
			addSecret(ctx, secretName, value.text);
			secretEnv.push({ name: key, secretName });
			if (!value.generated) {
				ctx.notes.push(
					ctx.compose
						? `${name}: ${key} holds a credential and is stored as the environment secret "${secretName}"`
						: `${name}: ${key} uses a fixed value from the template; rotate the secret "${secretName}" after deploying`,
				);
			}
		} else {
			env[key] = value.text;
		}
	}

	const entrypoint =
		def.entrypoint === undefined ? undefined : toArgv(ctx, original, "entrypoint", def.entrypoint);
	const args =
		def.command === undefined ? undefined : toArgv(ctx, original, "command", def.command);
	const ports = parsePorts(ctx, original, def);
	const extracted = ctx.compose
		? { def, mounts: [] as ConfigMountDraft[] }
		: extractConfigMounts(ctx, original, def);
	const volumes = parseVolumes(ctx, original, extracted.def, declaredVolumes);
	let configBytes = 0;
	const configMounts = extracted.mounts.map((m) => ({
		mountPath: m.mountPath,
		files: m.files.map((f) => {
			const text = rewriteHosts(ctx, null, f.content.text);
			configBytes += new TextEncoder().encode(text).length;
			if (!f.content.generated && !CONTENT_CREDENTIALS.test(text))
				return { name: f.name, content: text };
			// Generated or credential-bearing content stays out of the spec: it is an environment secret.
			const secretName = secretNameFor(ctx, name, `cfg-${f.name}`, null);
			addSecret(ctx, secretName, text);
			return { name: f.name, secret: true as const, secretName };
		}),
	}));
	if (configBytes > CONFIG_MOUNTS_MAX_BYTES) {
		unsupported(
			ctx,
			`${original}.volumes`,
			`config files total ${configBytes} bytes, more than the ${CONFIG_MOUNTS_MAX_BYTES} byte limit`,
		);
	}
	const health = parseHealth(ctx, original, def.healthcheck);
	const user = parseUser(ctx, original, def.user, image);
	const profile = imageProfile(image);
	const runAs = user ?? profile.runAs;
	if (!runAs && volumes.length > 0) {
		ctx.notes.push(
			`${name}: runs as the default uid 10001; ${image} has no known uid, check that its volumes are writable`,
		);
	}

	const serviceDomains = ctx.domains.filter((d) => d.service === original);
	for (const d of serviceDomains) {
		if (!ports.some((p) => p.container === d.port && p.protocol === "tcp")) {
			ports.push({ container: d.port, protocol: "tcp" });
		}
	}
	const workdir =
		def.working_dir === undefined
			? undefined
			: interpolateOrThrow(ctx, String(def.working_dir), `${original}.working_dir`).text;

	const spec: ServiceSpecInput = {
		source: built ? composeBuildSource(ctx, original, def) : { type: "image", image },
		nodeId: ctx.opts.nodeId,
		replicas: 1,
		...(entrypoint ? { command: entrypoint } : {}),
		...(args ? { args } : {}),
		...(workdir ? { workdir } : {}),
		env,
		secretEnv,
		ports,
		resources: {
			cpuMillis: profile.cpuMillis ?? 500,
			memoryMiB: profile.memoryMiB ?? 512,
		},
		volumes,
		...(configMounts.length > 0 ? { configMounts } : {}),
		domains: serviceDomains.map((d) => ({
			host: d.host,
			port: d.port,
			path: d.path,
		})),
		...(health ? { health } : {}),
		// Rolling would run old and new containers on one data volume at the same time.
		strategy: { type: volumes.length > 0 ? "recreate" : "rolling" },
		...(runAs ? { security: { runAsUser: runAs.uid, runAsGroup: runAs.gid } } : {}),
		exposure: serviceDomains.length > 0 ? "public" : "internal",
	};
	return { name, spec, dependsOn: parseDependsOn(ctx, original, def.depends_on) };
}

export type DocumentIssue = { construct: string; reason: string; severity: "error" | "warning" };

const COMPOSE_TOP_LEVEL = new Set(["services", "volumes", "version", "name"]);

/**
 * Top-level keys and volume declarations of a compose document, and the set of declared volume names.
 * A template stops at the first error; a stack reports every one.
 */
export function documentIssues(
	compose: Dict,
	composeMode: boolean,
): { issues: DocumentIssue[]; declaredVolumes: Set<string> } {
	const issues: DocumentIssue[] = [];
	for (const key of Object.keys(compose)) {
		if (key === "configs" || key === "secrets") {
			issues.push({
				construct: key,
				reason: UNSUPPORTED_REASONS[key] ?? "not supported",
				severity: "error",
			});
		} else if (composeMode && key === "networks") {
			issues.push({
				construct: key,
				reason: "custom networks are ignored, services share one environment network",
				severity: "warning",
			});
		} else if (composeMode && !COMPOSE_TOP_LEVEL.has(key) && !key.startsWith("x-")) {
			issues.push({
				construct: key,
				reason: "this top-level compose key is not supported",
				severity: "error",
			});
		}
	}
	const declaredVolumes = new Set<string>();
	for (const [volName, volDef] of Object.entries(isDict(compose.volumes) ? compose.volumes : {})) {
		const construct = `volumes.${volName}`;
		if (isDict(volDef)) {
			if (volDef.external)
				issues.push({ construct, reason: "external volumes are not supported", severity: "error" });
			if (volDef.driver !== undefined && volDef.driver !== "local")
				issues.push({
					construct,
					reason: `volume driver "${String(volDef.driver)}" is not supported`,
					severity: "error",
				});
			if (volDef.driver_opts !== undefined)
				issues.push({
					construct,
					reason: "volume driver options (for example bind mounts) are not supported",
					severity: "error",
				});
		}
		declaredVolumes.add(volName);
	}
	return { issues, declaredVolumes };
}

export type CheckedService = {
	spec: ServiceSpec | null;
	errors: string[];
	/** Policy warnings, to be shown as notes. */
	warnings: string[];
};

/** Parses a converted spec and runs the platform policy over it. Errors block; warnings are notes. */
export function validateConvertedService(s: InstantiatedService): CheckedService {
	const parsed = ServiceSpecSchema.safeParse(s.spec);
	if (!parsed.success) {
		const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
		return {
			spec: null,
			errors: [`service ${s.name} does not satisfy the service spec: ${issues}`],
			warnings: [],
		};
	}
	const violations = evaluateServiceSpecPolicy(parsed.data);
	const errors = violations
		.filter((v) => v.severity === "error")
		.map((v) => `${v.path}: ${v.message}`);
	return {
		spec: errors.length > 0 ? null : parsed.data,
		errors:
			errors.length > 0 ? [`service ${s.name} violates platform policy: ${errors.join("; ")}`] : [],
		warnings: violations.map((v) => `${v.path}: ${v.message}`),
	};
}

export function buildTemplate(def: TemplateSource, opts: InstantiateOptions): InstantiatedTemplate {
	let compose: unknown;
	try {
		compose = parseYaml(def.compose, { merge: true });
	} catch (e) {
		throw new TemplateDefinitionError(
			def.id,
			`docker-compose.yml: ${e instanceof Error ? e.message : String(e)}`,
		);
	}
	if (!isDict(compose) || !isDict(compose.services)) {
		throw new TemplateDefinitionError(def.id, "docker-compose.yml has no services");
	}
	const { issues, declaredVolumes } = documentIssues(compose, false);
	const firstError = issues.find((i) => i.severity === "error");
	if (firstError)
		throw new UnsupportedConstructError(def.id, firstError.construct, firstError.reason);

	const serviceNames = Object.keys(compose.services);
	const nameMap = new Map<string, string>();
	const taken = new Set<string>();
	for (const original of serviceNames) {
		const final = serviceNameFor(original, opts.namePrefix);
		if (!SLUG_RE.test(final) || taken.has(final)) {
			throw new TemplateDefinitionError(
				def.id,
				`service "${original}" cannot be named "${final}" (not a valid, unique service name)`,
			);
		}
		taken.add(final);
		nameMap.set(original, final);
	}

	const instance = opts.namePrefix ?? def.id;
	const src = createByteSource(opts.random ?? systemRandom);
	const config = resolveTemplateConfig(def.toml, {
		templateId: def.id,
		instance,
		projectSlug: opts.projectSlug,
		baseDomain: opts.baseDomain ?? "localhost",
		domainOverrides: Object.fromEntries(
			Object.entries(opts.domains ?? {}).map(([k, v]) => [k, v.toLowerCase()]),
		),
		src,
		now: opts.now ?? (() => new Date()),
	});
	for (const d of config.domains) {
		if (!nameMap.has(d.service)) {
			throw new TemplateDefinitionError(def.id, `domain targets unknown service "${d.service}"`);
		}
	}

	const envByKey = new Map(config.env.map((e) => [e.key, e.value]));
	const ctx: Context = {
		def,
		opts,
		instance,
		nameMap,
		envLookup: (n) => envByKey.get(n),
		envFile: config.env,
		domains: config.domains,
		configFiles: config.files,
		secrets: new Map(),
		notes: [...config.notes],
		volumeOwners: new Map(),
	};

	const services = orderByDependencies(
		ctx,
		serviceNames.map((original) =>
			convertService(ctx, original, (compose.services as Dict)[original], declaredVolumes),
		),
	);

	const result: InstantiatedService[] = [];
	for (const s of services) {
		const checked = validateConvertedService(s);
		for (const v of checked.warnings) ctx.notes.push(`${s.name}: ${v}`);
		if (checked.errors.length > 0) {
			throw new TemplateDefinitionError(def.id, checked.errors.join("; "));
		}
		if (checked.spec) result.push({ name: s.name, spec: checked.spec, dependsOn: s.dependsOn });
	}

	return {
		services: result,
		generatedSecrets: [...ctx.secrets].map(([name, value]) => ({ name, value })),
		notes: ctx.notes,
	};
}
