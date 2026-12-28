import { AppError, HOSTNAME_RE, SLUG_RE } from "@wcws/shared";
import { z } from "zod";
import catalogFile from "../vendor/catalog.json" with { type: "json" };
import { buildTemplate } from "./convert";
import { TemplateNotFoundError } from "./errors";
import type { InstantiatedTemplate, InstantiateOptions } from "./types";

export type TemplateMeta = {
	id: string;
	name: string;
	description: string;
	version: string;
	tags: string[];
	links: Record<string, string>;
	/** Inline `data:` URI of the template logo, or null when upstream has none or it is too large. */
	logo: string | null;
};

export type TemplateDetail = TemplateMeta & {
	services: Array<{
		name: string;
		image: string;
		ports: number[];
		volumes: string[];
		/** Names of services that start before this one. */
		dependsOn: string[];
		public: boolean;
	}>;
};

const CatalogFileSchema = z.object({
	upstream: z.string(),
	commit: z.string().regex(/^[0-9a-f]{40}$/),
	templates: z.record(
		z.string(),
		z.object({
			meta: z.object({
				id: z.string(),
				name: z.string(),
				description: z.string(),
				version: z.string(),
				tags: z.array(z.string()),
				links: z.record(z.string(), z.string()),
				logo: z.string().nullable(),
			}),
			compose: z.string(),
			toml: z.string(),
		}),
	),
});

// Parsed once, lazily: importing the package must stay cheap for processes that never list templates.
let loaded: z.infer<typeof CatalogFileSchema> | undefined;
function catalog(): z.infer<typeof CatalogFileSchema> {
	loaded ??= CatalogFileSchema.parse(catalogFile);
	return loaded;
}

/** Upstream commit the vendored templates were taken from. */
export function catalogSource(): { repository: string; commit: string } {
	const { upstream, commit } = catalog();
	return { repository: upstream, commit };
}

export function listTemplates(): TemplateMeta[] {
	return Object.values(catalog().templates)
		.map((t) => ({ ...t.meta, tags: [...t.meta.tags], links: { ...t.meta.links } }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

const detailCache = new Map<string, TemplateDetail>();

/** Metadata plus the services a deployment would create. Returns null for unknown ids. */
export function getTemplate(id: string): TemplateDetail | null {
	const entry = catalog().templates[id];
	if (!entry) return null;
	const cached = detailCache.get(id);
	if (cached) return cached;
	// Fixed inputs: only the shape of the result is used here, never its values.
	let counter = 0;
	const built = buildTemplate(
		{ id, compose: entry.compose, toml: entry.toml },
		{
			projectSlug: "preview",
			nodeId: "preview",
			random: () => Uint8Array.of(counter++ & 0xff),
		},
	);
	const detail: TemplateDetail = {
		...entry.meta,
		tags: [...entry.meta.tags],
		links: { ...entry.meta.links },
		services: built.services.map((s) => ({
			name: s.name,
			image: s.spec.source.type === "image" ? s.spec.source.image : "",
			ports: (s.spec.ports ?? []).map((p) => p.container),
			volumes: (s.spec.volumes ?? []).map((v) => v.mountPath),
			dependsOn: s.dependsOn,
			public: s.spec.exposure === "public",
		})),
	};
	detailCache.set(id, detail);
	return detail;
}

/**
 * Turns a template into service specs ready to deploy. Throws `UnsupportedConstructError` or
 * `TemplateDefinitionError` when the template cannot be run faithfully, and `AppError(BAD_REQUEST)`
 * for invalid options. Secrets are returned separately and never appear in `env`.
 */
export function instantiateTemplate(id: string, options: InstantiateOptions): InstantiatedTemplate {
	const entry = catalog().templates[id];
	if (!entry) throw new TemplateNotFoundError(id);
	if (!SLUG_RE.test(options.projectSlug)) {
		throw new AppError("BAD_REQUEST", "projectSlug must be a valid slug.");
	}
	if (options.nodeId.length === 0) throw new AppError("BAD_REQUEST", "nodeId is required.");
	if (options.baseDomain !== undefined && !HOSTNAME_RE.test(options.baseDomain)) {
		throw new AppError("BAD_REQUEST", "baseDomain must be a valid hostname.");
	}
	if (options.namePrefix !== undefined && !SLUG_RE.test(options.namePrefix)) {
		throw new AppError("BAD_REQUEST", "namePrefix must be a valid slug.");
	}
	for (const [slot, host] of Object.entries(options.domains ?? {})) {
		if (!HOSTNAME_RE.test(host.toLowerCase())) {
			throw new AppError("BAD_REQUEST", `domains["${slot}"] is not a valid hostname.`);
		}
	}
	return buildTemplate({ id, compose: entry.compose, toml: entry.toml }, options);
}
