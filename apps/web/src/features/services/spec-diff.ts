import { canonicalize } from "@wcws/shared";

export type DiffKind = "added" | "removed" | "changed";

export interface DiffEntry {
	/** First path segment, used to group the list (`domains`, `env`, `security`). */
	section: string;
	/** Readable path, for example `env.LOG_LEVEL` or `domains[app.example.com/].port`. */
	path: string;
	kind: DiffKind;
	before?: string;
	after?: string;
}

/**
 * Arrays of objects are matched by identity, not position, so removing the first port is one entry, not three.
 * Keys are paths with the identity brackets collapsed (`configMounts[].files`).
 */
const IDENTITY: Record<string, (item: Record<string, unknown>) => string> = {
	ports: (p) => `${String(p.container)}/${String(p.protocol)}`,
	domains: (d) => `${String(d.host)}${String(d.path)}`,
	volumes: (v) => String(v.name),
	secretEnv: (s) => String(s.name),
	databaseLinks: (l) => String(l.env),
	redirects: (r) => `${String(r.fromHost ?? "*")}${String(r.fromPath ?? "/")}`,
	"basicAuth.users": (u) => String(u.username),
	configMounts: (m) => String(m.mountPath),
	"configMounts[].files": (f) => String(f.name),
};

const MAX_SHOWN = 400;

/** Long values (a config file, a big record) are cut so the review dialog stays readable. */
function clip(text: string): string {
	if (text.length <= MAX_SHOWN) return text;
	return `${text.slice(0, MAX_SHOWN)}... (${text.length - MAX_SHOWN} more characters)`;
}

/** A spec that predates a key reads as the key's default, so an older service shows no phantom change. */
const isDefaultValue = (v: unknown): boolean =>
	v === "none" || v === "unless-stopped" || (Array.isArray(v) && v.length === 0);

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const show = (v: unknown): string => clip(typeof v === "string" ? v : canonicalize(v));

function sectionOf(path: string): string {
	return path.split(/[.[]/)[0] ?? path;
}

function compare(path: string, a: unknown, b: unknown, out: DiffEntry[]): void {
	if (a === undefined && b === undefined) return;
	if ((a === undefined && isDefaultValue(b)) || (b === undefined && isDefaultValue(a))) return;
	if (a !== undefined && b !== undefined && canonicalize(a) === canonicalize(b)) return;
	const section = sectionOf(path);
	const identify = IDENTITY[path.replace(/\[[^\]]*\]/g, "[]")];
	if (a === undefined) {
		out.push({ section, path, kind: "added", after: show(b) });
	} else if (b === undefined) {
		out.push({ section, path, kind: "removed", before: show(a) });
	} else if (isObject(a) && isObject(b)) {
		const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
		for (const k of keys) compare(path === "" ? k : `${path}.${k}`, a[k], b[k], out);
	} else if (Array.isArray(a) && Array.isArray(b) && identify) {
		const index = (list: unknown[]) =>
			new Map(list.filter(isObject).map((item) => [identify(item), item] as const));
		const left = index(a);
		const right = index(b);
		for (const id of new Set([...left.keys(), ...right.keys()])) {
			compare(`${path}[${id}]`, left.get(id), right.get(id), out);
		}
	} else {
		out.push({ section, path, kind: "changed", before: show(a), after: show(b) });
	}
}

/** Structural difference between two specs, grouped-ready and stable (sorted by path). */
export function diffSpecs(before: unknown, after: unknown): DiffEntry[] {
	const out: DiffEntry[] = [];
	compare("", before, after, out);
	return out;
}

export function groupDiff(entries: readonly DiffEntry[]): [string, DiffEntry[]][] {
	const groups = new Map<string, DiffEntry[]>();
	for (const e of entries) groups.set(e.section, [...(groups.get(e.section) ?? []), e]);
	return [...groups];
}
