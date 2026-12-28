import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { TemplateDefinitionError } from "./errors";
import { type ByteSource, randomHex, runHelper } from "./helpers";
import { interpolate, type Resolved } from "./interpolate";

const scalar = z.union([z.string(), z.number(), z.boolean()]).transform(String);

const TemplateTomlSchema = z.object({
	variables: z.record(z.string(), scalar).default({}),
	config: z
		.object({
			domains: z
				.array(
					z.object({
						serviceName: z.string().min(1),
						port: z.number().int().min(1).max(65_535),
						host: z.string().min(1),
						path: z.string().optional(),
					}),
				)
				.default([]),
			env: z.union([z.array(z.string()), z.record(z.string(), scalar)]).default([]),
			mounts: z
				.array(
					z.object({
						filePath: z.string().min(1),
						content: z.string(),
						serviceName: z.string().optional(),
					}),
				)
				.default([]),
		})
		.default({ domains: [], env: [], mounts: [] }),
});

export type ResolveOptions = {
	templateId: string;
	/** Used to build default hostnames. */
	instance: string;
	projectSlug: string;
	baseDomain: string;
	/** Domain overrides, keyed by variable name, `service` (when it has one domain) or `service:port`. */
	domainOverrides: Record<string, string>;
	src: ByteSource;
	now: () => Date;
};

export type ResolvedDomain = {
	service: string;
	port: number;
	path: string;
	host: string;
};

export type ResolvedConfigFile = {
	/** Path relative to the blueprint's files directory, without leading `./` or `/`. */
	path: string;
	content: Resolved;
};

export type ResolvedConfig = {
	env: Array<{ key: string; value: Resolved }>;
	domains: ResolvedDomain[];
	/** Config files the blueprint writes next to the compose file (`../files/<filePath>`), content interpolated. */
	files: ResolvedConfigFile[];
	/** Every variable that is generated key material, by name (used for tests and diagnostics). */
	variables: Map<string, Resolved>;
	/** Host names assigned to `${domain}` slots, with the slot that produced them. */
	notes: string[];
};

const REFERENCE = /\$\{([^}]+)\}/g;
const ENV_ENTRY = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

function hostLabel(instance: string, projectSlug: string, suffix: string): string {
	const head = `${instance}-${projectSlug}`
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.slice(0, 56)
		.replace(/-+$/, "");
	return `${head}-${suffix}`;
}

export function resolveTemplateConfig(tomlSource: string, opts: ResolveOptions): ResolvedConfig {
	const fail = (message: string): never => {
		throw new TemplateDefinitionError(opts.templateId, message);
	};

	let parsed: z.infer<typeof TemplateTomlSchema>;
	try {
		parsed = TemplateTomlSchema.parse(parseToml(tomlSource));
	} catch (e) {
		return fail(`template.toml: ${e instanceof Error ? e.message : String(e)}`);
	}
	const rawVariables = parsed.variables;
	const domainEntries = parsed.config.domains;
	const resolvedVars = new Map<string, Resolved>();
	const inProgress = new Set<string>();
	const notes: string[] = [];
	const usedOverrides = new Set<string>();
	const knownSlots = new Set<string>();

	const entriesPerService = new Map<string, number>();
	for (const d of domainEntries) {
		entriesPerService.set(d.serviceName, (entriesPerService.get(d.serviceName) ?? 0) + 1);
	}
	// A bare service key is unambiguous only when the service has exactly one domain entry.
	const serviceKey = (service: string): string[] =>
		entriesPerService.get(service) === 1 ? [service] : [];
	const slotsForVariable = (name: string): string[] => [
		name,
		...domainEntries
			.filter((d) => d.host.includes(`\${${name}}`))
			.flatMap((d) => [`${d.serviceName}:${d.port}`, ...serviceKey(d.serviceName)]),
	];

	const domainFor = (slots: string[], label: string): string => {
		for (const s of slots) knownSlots.add(s);
		const hit = slots.find((s) => opts.domainOverrides[s] !== undefined);
		if (hit !== undefined) {
			usedOverrides.add(hit);
			return (opts.domainOverrides[hit] ?? "").toLowerCase();
		}
		const suffix = randomHex(opts.src, 4);
		const host = `${hostLabel(opts.instance, opts.projectSlug, suffix)}.${opts.baseDomain}`;
		notes.push(`Domain for ${label}: ${host}`);
		return host;
	};

	const resolveString = (
		raw: string,
		slots: string[],
		label: string,
		lenient = false,
	): Resolved => {
		let generated = false;
		const text = raw.replace(REFERENCE, (_m, token: string) => {
			if (token === "domain") return domainFor(slots, label);
			const helper = runHelper(token, {
				src: opts.src,
				now: opts.now,
				variable: (name) => (name in rawVariables ? resolveVariable(name).text : undefined),
			});
			if (helper) {
				generated ||= helper.secret;
				return helper.text;
			}
			if (!(token in rawVariables)) {
				// .env values may reference earlier .env entries; compose resolves those later.
				if (lenient) return `\${${token}}`;
				return fail(`unknown variable or helper \${${token}} in "${label}"`);
			}
			const value = resolveVariable(token);
			generated ||= value.generated;
			return value.text;
		});
		const whole = /^\$\{([^}:]+)\}$/.exec(raw)?.[1];
		const origin = whole && whole in rawVariables ? `var:${whole}` : null;
		return { text, generated, origin };
	};

	function resolveVariable(name: string): Resolved {
		const cached = resolvedVars.get(name);
		if (cached) return cached;
		if (inProgress.has(name)) return fail(`variable "${name}" references itself`);
		inProgress.add(name);
		const value = resolveString(rawVariables[name] ?? "", slotsForVariable(name), name);
		inProgress.delete(name);
		resolvedVars.set(name, value);
		return value;
	}

	try {
		for (const name of Object.keys(rawVariables)) resolveVariable(name);
	} catch (e) {
		if (e instanceof TemplateDefinitionError) throw e;
		return fail(e instanceof Error ? e.message : String(e));
	}

	const guard = <T>(fn: () => T): T => {
		try {
			return fn();
		} catch (e) {
			if (e instanceof TemplateDefinitionError) throw e;
			return fail(e instanceof Error ? e.message : String(e));
		}
	};

	const domains = domainEntries.map((d): ResolvedDomain => {
		const slots = [`${d.serviceName}:${d.port}`, ...serviceKey(d.serviceName)];
		const host = guard(() => resolveString(d.host, slots, `${d.serviceName}:${d.port}`)).text;
		return { service: d.serviceName, port: d.port, path: d.path ?? "/", host };
	});

	const rawEnv = parsed.config.env;
	const envPairs = (
		Array.isArray(rawEnv)
			? rawEnv.map((line): [string, string] => {
					const m = ENV_ENTRY.exec(line);
					if (!m) return fail(`config.env entry "${line}" is not KEY=VALUE`);
					return [m[1] ?? "", m[2] ?? ""];
				})
			: Object.entries(rawEnv)
	).map(([key, raw]) => [key, raw] as const);

	// Like a compose .env file: values may reference entries defined above them.
	const envSoFar = new Map<string, Resolved>();
	const env = envPairs.map(([key, raw]) => {
		let value = guard(() => resolveString(raw, [], `env ${key}`, true));
		if (value.text.includes("$")) {
			const r = guard(() => interpolate(value.text, (n) => envSoFar.get(n)));
			for (const n of r.notes) notes.push(`env ${key}: ${n}`);
			value = {
				text: r.text,
				generated: value.generated || r.generated,
				origin: value.origin ?? r.origin,
			};
		}
		envSoFar.set(key, value);
		return { key, value };
	});

	const files = parsed.config.mounts.map((m): ResolvedConfigFile => {
		const path = m.filePath.replace(/^(\.\/|\/)+/, "");
		const slots = m.serviceName === undefined ? [] : serviceKey(m.serviceName);
		return {
			path,
			content: guard(() => resolveString(m.content, slots, `config file ${path}`, true)),
		};
	});
	const seenPaths = new Set<string>();
	for (const f of files) {
		if (seenPaths.has(f.path)) fail(`config.mounts lists "${f.path}" twice`);
		seenPaths.add(f.path);
	}

	for (const key of Object.keys(opts.domainOverrides)) {
		if (!usedOverrides.has(key)) {
			const available = [...knownSlots].sort().join(", ") || "none";
			fail(
				`domains["${key}"] does not match a domain slot of this template (available: ${available})`,
			);
		}
	}

	return { env, domains, files, variables: resolvedVars, notes };
}
