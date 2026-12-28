import { TemplateDefinitionError, UnsupportedConstructError } from "./errors";
import { interpolate, type Resolved } from "./interpolate";
import type { ResolvedConfigFile, ResolvedDomain } from "./resolve";
import type { InstantiateOptions, TemplateSource } from "./types";

export type Dict = Record<string, unknown>;

export const isDict = (v: unknown): v is Dict =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const HOST_KEY = /(HOST|ADDR|SERVER|ENDPOINT)/i;

/** Set when the document is a user's compose file (a stack) instead of a vendored template. */
type ComposeMode = {
	/** Repository the compose file was read from; null for a pasted file, which cannot build. */
	git: {
		repoUrl: string;
		ref: string;
		gitProviderId: string | undefined;
		composeDir: string;
	} | null;
};

export type Context = {
	def: TemplateSource;
	opts: InstantiateOptions;
	instance: string;
	nameMap: Map<string, string>;
	envLookup: (name: string) => Resolved | undefined;
	envFile: Array<{ key: string; value: Resolved }>;
	domains: ResolvedDomain[];
	configFiles: ResolvedConfigFile[];
	secrets: Map<string, string>;
	notes: string[];
	volumeOwners: Map<string, string>;
	compose?: ComposeMode;
	/** Compose mode: constructs that were changed on purpose, reported to the user as warnings. */
	warnings?: Array<{ construct: string; reason: string }>;
};

export function unsupported(ctx: Context, construct: string, reason: string): never {
	throw new UnsupportedConstructError(ctx.def.id, construct, reason);
}

export function rewriteHosts(ctx: Context, key: string | null, text: string): string {
	let out = text;
	for (const [original, final] of ctx.nameMap) {
		if (original === final) continue;
		const escaped = original.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		out = out.replace(new RegExp(`(@|//)${escaped}(?=[:/?,]|$)`, "g"), `$1${final}`);
		if (key && HOST_KEY.test(key) && new RegExp(`^${escaped}(:\\d+)?$`).test(out)) {
			out = out.replace(original, final);
		}
	}
	return out;
}

export function interpolateOrThrow(ctx: Context, raw: string, where: string): Resolved {
	try {
		const r = interpolate(raw, ctx.envLookup);
		for (const n of r.notes) ctx.notes.push(`${where}: ${n}`);
		return r;
	} catch (e) {
		throw new TemplateDefinitionError(
			ctx.def.id,
			`${where}: ${e instanceof Error ? e.message : String(e)}`,
		);
	}
}
