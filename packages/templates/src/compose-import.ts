import path from "node:path";
import { type ServiceSpec, SLUG_RE } from "@wcws/shared";
import { parse as parseYaml } from "yaml";
import { parseVolumes, serviceKeyIssues } from "./compose";
import { type Context, type Dict, isDict } from "./context";
import {
	convertService,
	documentIssues,
	orderByDependencies,
	serviceNameFor,
	validateConvertedService,
} from "./convert";
import { MAX_DOTENV_BYTES, parseDotenv } from "./dotenv";
import { TemplateDefinitionError, UnsupportedConstructError } from "./errors";
import { type Resolved, variableReferences } from "./interpolate";
import { isSecretEntry } from "./secret-entry";
import type { InstantiatedService } from "./types";

/** A compose file larger than this is refused before it is parsed. */
export const MAX_COMPOSE_BYTES = 256 * 1024;
export const MAX_COMPOSE_SERVICES = 50;
const MAX_COMPOSE_DEPTH = 32;
const MAX_ISSUES = 200;
/** Expanding aliases is bounded: a file that expands further than this is a YAML bomb. */
const MAX_ALIAS_COUNT = 100;

export type ComposeGitInput = {
	repoUrl: string;
	ref: string;
	gitProviderId?: string | undefined;
	/** Path of the compose file inside the repository; build contexts resolve relative to its directory. */
	composePath: string;
};

export type ComposeImportInput = {
	yaml: string;
	/** The stack-level `.env` text: provides `${VAR}` values and `env_file: .env`. */
	envText?: string;
	stackSlug: string;
	projectSlug: string;
	nodeId: string;
	/** Prefix of every service name, `<prefix>-<compose name>`. */
	namePrefix?: string | undefined;
	git?: ComposeGitInput | undefined;
};

export type ComposeIssue = {
	/** The compose service the issue is about, or null for the document. */
	service: string | null;
	construct: string;
	reason: string;
	severity: "error" | "warning";
};

export type ComposeEnvReference = {
	name: string;
	/** Final names of the services that use the variable. */
	services: string[];
	required: boolean;
	hasDefault: boolean;
	/** Whether the stack-level environment defines it. */
	defined: boolean;
	/** Whether the value looks like a credential (it becomes an environment secret). */
	secret: boolean;
};

export type ComposeServicePlan = {
	/** Final service name. */
	name: string;
	/** Key in the compose file. */
	composeName: string;
	spec: ServiceSpec;
	dependsOn: string[];
	/** Built from the repository (a git source) instead of a published image. */
	built: boolean;
};

export type ComposeImportResult = {
	/** In dependency order: every service comes after the ones it depends on. */
	services: ComposeServicePlan[];
	envRefs: ComposeEnvReference[];
	/** Environment secrets the stack needs, with values. Server side only, never returned to a client. */
	secrets: Array<{ name: string; value: string }>;
	issues: ComposeIssue[];
	notes: string[];
	/** No errors and at least one service. */
	ok: boolean;
};

const failed = (issue: ComposeIssue): ComposeImportResult => ({
	services: [],
	envRefs: [],
	secrets: [],
	issues: [issue],
	notes: [],
	ok: false,
});

const documentError = (construct: string, reason: string): ComposeImportResult =>
	failed({ service: null, construct, reason, severity: "error" });

function depthOf(value: unknown, limit: number): number {
	if (limit < 0) return 0;
	const children = Array.isArray(value) ? value : isDict(value) ? Object.values(value) : null;
	if (!children) return 0;
	let deepest = 0;
	for (const child of children) deepest = Math.max(deepest, depthOf(child, limit - 1));
	return 1 + deepest;
}

function parseCompose(text: string): { doc: Dict } | { error: ComposeImportResult } {
	if (new TextEncoder().encode(text).length > MAX_COMPOSE_BYTES) {
		return { error: documentError("yaml", "the compose file is larger than 256 KiB") };
	}
	let doc: unknown;
	try {
		doc = parseYaml(text, { merge: true, maxAliasCount: MAX_ALIAS_COUNT, uniqueKeys: true });
	} catch (e) {
		const text = String(e);
		const message = /call stack/i.test(text) ? "the file is nested too deeply" : text;
		return { error: documentError("yaml", message.split("\n")[0] ?? "invalid YAML") };
	}
	if (!isDict(doc) || !isDict(doc.services)) {
		return { error: documentError("services", "the compose file has no services") };
	}
	if (depthOf(doc, MAX_COMPOSE_DEPTH + 1) > MAX_COMPOSE_DEPTH) {
		return {
			error: documentError("yaml", `the file is nested deeper than ${MAX_COMPOSE_DEPTH} levels`),
		};
	}
	if (Object.keys(doc.services).length === 0) {
		return { error: documentError("services", "the compose file has no services") };
	}
	if (Object.keys(doc.services).length > MAX_COMPOSE_SERVICES) {
		return {
			error: documentError("services", `more than ${MAX_COMPOSE_SERVICES} services in one stack`),
		};
	}
	return { doc };
}

/** Every `${VAR}` used by a service definition (anywhere in its strings), once per name. */
function collectReferences(
	value: unknown,
	into: Map<string, { required: boolean; hasDefault: boolean }>,
): void {
	if (typeof value === "string") {
		for (const ref of variableReferences(value)) {
			const known = into.get(ref.name);
			into.set(ref.name, {
				required: (known?.required ?? false) || ref.required,
				hasDefault: (known?.hasDefault ?? false) || ref.hasDefault,
			});
		}
	} else if (Array.isArray(value)) {
		for (const v of value) collectReferences(v, into);
	} else if (isDict(value)) {
		for (const v of Object.values(value)) collectReferences(v, into);
	}
}

/** Splits `where: message` errors of the shared helpers into a construct and a reason. */
function definitionIssue(service: string, error: TemplateDefinitionError): ComposeIssue {
	const at = error.detail.indexOf(": ");
	return at === -1
		? { service, construct: service, reason: error.detail, severity: "error" }
		: {
				service,
				construct: error.detail.slice(0, at),
				reason: error.detail.slice(at + 2),
				severity: "error",
			};
}

/**
 * Converts a user's compose file into service specs with the same converter the templates use, but
 * collecting every blocked or ignored construct instead of stopping at the first. Nothing here touches
 * the database or the network. Anything that would widen what a container can reach (privileged,
 * host networking, the Docker socket, host bind mounts, build contexts outside the repository, ...)
 * is an `error` issue and the file is not `ok`; options that only the platform decides are `warning`s.
 */
export function convertCompose(input: ComposeImportInput): ComposeImportResult {
	if (!SLUG_RE.test(input.stackSlug)) {
		return documentError("name", "the stack name is not a valid slug");
	}
	const parsedEnv = parseDotenv(input.envText ?? "");
	const issues: ComposeIssue[] = parsedEnv.problems.map((p) => ({
		service: null,
		construct: p.line === 0 ? ".env" : `.env line ${p.line}`,
		reason: p.message,
		severity: "error" as const,
	}));
	if (new TextEncoder().encode(input.envText ?? "").length > MAX_DOTENV_BYTES) {
		return { ...documentError(".env", "the environment is larger than 64 KiB"), issues };
	}
	const parsed = parseCompose(input.yaml);
	if ("error" in parsed) return { ...parsed.error, issues: [...issues, ...parsed.error.issues] };
	const { doc } = parsed;
	const services = doc.services as Dict;

	const envMap = new Map(parsedEnv.entries.map((e) => [e.key, e.value]));
	const asResolved = (value: string): Resolved => ({ text: value, generated: false, origin: null });
	const nameMap = new Map<string, string>();
	const taken = new Set<string>();
	const composeNames = Object.keys(services);
	for (const original of composeNames) {
		const final = serviceNameFor(original, input.namePrefix);
		if (!SLUG_RE.test(final) || taken.has(final)) {
			issues.push({
				service: original,
				construct: original,
				reason: `cannot be named "${final}" (not a valid, unique service name; at most 48 characters of lowercase letters, digits and dashes)`,
				severity: "error",
			});
			continue;
		}
		taken.add(final);
		nameMap.set(original, final);
	}

	const composeDir = input.git
		? path.posix.dirname(path.posix.normalize(input.git.composePath))
		: ".";
	const ctx: Context = {
		def: { id: input.stackSlug, compose: input.yaml, toml: "" },
		opts: {
			projectSlug: input.projectSlug,
			nodeId: input.nodeId,
			...(input.namePrefix ? { namePrefix: input.namePrefix } : {}),
		},
		instance: input.stackSlug,
		nameMap,
		envLookup: (n) => {
			const v = envMap.get(n);
			return v === undefined ? undefined : asResolved(v);
		},
		envFile: parsedEnv.entries.map((e) => ({ key: e.key, value: asResolved(e.value) })),
		domains: [],
		configFiles: [],
		secrets: new Map(),
		notes: [],
		volumeOwners: new Map(),
		warnings: [],
		compose: {
			git: input.git
				? {
						repoUrl: input.git.repoUrl,
						ref: input.git.ref,
						gitProviderId: input.git.gitProviderId,
						composeDir,
					}
				: null,
		},
	};

	const document = documentIssues(doc, true);
	for (const d of document.issues) issues.push({ service: null, ...d });

	const converted: InstantiatedService[] = [];
	for (const original of composeNames) {
		if (!nameMap.has(original)) continue;
		const raw = services[original];
		const keyIssues = isDict(raw) ? serviceKeyIssues(raw, true) : [];
		for (const k of keyIssues) {
			issues.push({
				service: original,
				construct: `${original}.${k.key}`,
				reason: k.reason,
				severity: k.severity,
			});
		}
		const report = (issue: ComposeIssue) => {
			if (!issues.some((i) => i.construct === issue.construct && i.severity === "error")) {
				issues.push(issue);
			}
		};
		try {
			// Keep looking for further problems even when an option is already blocked; such a service is never used.
			const result = convertService(ctx, original, raw, document.declaredVolumes, true);
			if (!keyIssues.some((k) => k.severity === "error")) converted.push(result);
		} catch (e) {
			if (e instanceof UnsupportedConstructError) {
				report({ service: original, construct: e.construct, reason: e.reason, severity: "error" });
				if (e.construct === `${original}.volumes` && isDict(raw) && Array.isArray(raw.volumes)) {
					// One bad mount hides the others: look at each of them on its own.
					for (const mount of raw.volumes) {
						try {
							parseVolumes(ctx, original, { volumes: [mount] }, document.declaredVolumes);
						} catch (inner) {
							if (inner instanceof UnsupportedConstructError) {
								const duplicate = issues.some(
									(i) => i.construct === inner.construct && i.reason === inner.reason,
								);
								if (!duplicate) {
									issues.push({
										service: original,
										construct: inner.construct,
										reason: inner.reason,
										severity: "error",
									});
								}
							}
						}
					}
				}
			} else if (e instanceof TemplateDefinitionError) report(definitionIssue(original, e));
			else throw e;
		}
	}

	for (const w of ctx.warnings ?? []) {
		issues.push({
			service: w.construct.split(".")[0] ?? null,
			construct: w.construct,
			reason: w.reason,
			severity: "warning",
		});
	}

	const known = new Set(converted.map((s) => s.name));
	let ordered: InstantiatedService[] = [];
	try {
		const byName = new Map(converted.map((s) => [s.name, s]));
		ordered = orderByDependencies(
			ctx,
			converted.map((s) => ({ ...s, dependsOn: s.dependsOn.filter((d) => known.has(d)) })),
		)
			.map((s) => byName.get(s.name))
			.filter((s): s is InstantiatedService => s !== undefined);
	} catch (e) {
		if (!(e instanceof TemplateDefinitionError)) throw e;
		issues.push({ service: null, construct: "depends_on", reason: e.detail, severity: "error" });
	}

	const plans: ComposeServicePlan[] = [];
	const composeNameOf = new Map([...nameMap].map(([original, final]) => [final, original]));
	for (const s of ordered) {
		const checked = validateConvertedService(s);
		for (const w of checked.warnings) ctx.notes.push(`${s.name}: ${w}`);
		for (const reason of checked.errors) {
			issues.push({
				service: composeNameOf.get(s.name) ?? s.name,
				construct: "spec",
				reason,
				severity: "error",
			});
		}
		if (checked.spec) {
			plans.push({
				name: s.name,
				composeName: composeNameOf.get(s.name) ?? s.name,
				spec: checked.spec,
				dependsOn: s.dependsOn,
				built: checked.spec.source.type === "git",
			});
		}
	}

	const refs = new Map<string, { services: Set<string>; required: boolean; hasDefault: boolean }>();
	for (const original of composeNames) {
		const perService = new Map<string, { required: boolean; hasDefault: boolean }>();
		collectReferences(services[original], perService);
		for (const [name, info] of perService) {
			const entry = refs.get(name) ?? {
				services: new Set<string>(),
				required: false,
				hasDefault: false,
			};
			entry.services.add(nameMap.get(original) ?? original);
			entry.required ||= info.required;
			entry.hasDefault ||= info.hasDefault;
			refs.set(name, entry);
		}
	}
	const envRefs: ComposeEnvReference[] = [...refs]
		.map(([name, info]) => {
			const value = envMap.get(name);
			return {
				name,
				services: [...info.services].sort(),
				required: info.required,
				hasDefault: info.hasDefault,
				defined: value !== undefined,
				secret: value !== undefined && isSecretEntry(name, asResolved(value)),
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name));

	return {
		services: plans,
		envRefs,
		secrets: [...ctx.secrets].map(([name, value]) => ({ name, value })),
		issues: issues.slice(0, MAX_ISSUES),
		notes: [...new Set(ctx.notes)].slice(0, MAX_ISSUES),
		ok: plans.length > 0 && !issues.some((i) => i.severity === "error"),
	};
}
