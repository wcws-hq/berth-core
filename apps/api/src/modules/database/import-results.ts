import {
	type DatabaseEngine,
	DatabaseEngineSchema,
	type ImportVerification,
	type ImportVerifyRow,
} from "@wcws/shared";

/**
 * Reads the structured lines a job prints (`@berth <tag><TAB>fields...`; the node strips the marker and keeps the
 * rest, one string per line). Anything that does not parse is ignored, never guessed at.
 */

const fields = (line: string): string[] => line.split("\t");

const natural = (value: string | undefined): number | null => {
	if (value === undefined || !/^\d+$/.test(value.trim())) return null;
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : null;
};

export type SourceInfo = {
	engine: DatabaseEngine;
	/** The leading numeric version ("16.2", "8.0.36", "11.4.2"), or the whole string when it has none. */
	version: string;
	sizeBytes: number;
	/** Tables, collections or keys. */
	objects: number;
};

/** The version number at the start of a server's version string, without distribution suffixes. */
export function cleanVersion(raw: string): string {
	return /^\d+(?:\.\d+)*/.exec(raw.trim())?.[0] ?? raw.trim();
}

export function parseInfo(results: readonly string[]): SourceInfo | null {
	for (const line of results) {
		const [tag, engine, version, size, objects] = fields(line);
		if (tag !== "info") continue;
		const parsedEngine = DatabaseEngineSchema.safeParse(engine);
		const sizeBytes = natural(size);
		const count = natural(objects);
		if (!parsedEngine.success || version === undefined || sizeBytes === null || count === null) {
			continue;
		}
		return { engine: parsedEngine.data, version: cleanVersion(version), sizeBytes, objects: count };
	}
	return null;
}

export function parseDetect(results: readonly string[]): DatabaseEngine | null {
	for (const line of results) {
		const [tag, engine] = fields(line);
		if (tag !== "detect") continue;
		const parsed = DatabaseEngineSchema.safeParse(engine);
		if (parsed.success) return parsed.data;
	}
	return null;
}

export function parseBackup(
	results: readonly string[],
): { path: string; sizeBytes: number } | null {
	for (const line of results) {
		const [tag, path, size] = fields(line);
		if (tag !== "backup" || path === undefined || path === "") continue;
		const sizeBytes = natural(size);
		if (sizeBytes !== null && sizeBytes > 0) return { path, sizeBytes };
	}
	return null;
}

const OBJECT_LABEL: Record<DatabaseEngine, ImportVerification["objectLabel"]> = {
	postgres: "tables",
	mysql: "tables",
	mariadb: "tables",
	mongo: "collections",
	redis: "keys",
};

/**
 * Compares what the job counted on both sides. Rows are per table, collection or key set, sorted by name; a name
 * missing on one side is a mismatch. `ok` holds only when the object totals match and every row does.
 */
export function buildVerification(
	engine: DatabaseEngine,
	results: readonly string[],
): ImportVerification | null {
	const totals = { src: null as number | null, dst: null as number | null };
	const source = new Map<string, number>();
	const target = new Map<string, number>();
	for (const line of results) {
		const [tag, side, a, b] = fields(line);
		if (side !== "src" && side !== "dst") continue;
		if (tag === "objects") {
			const n = natural(a);
			if (n !== null) totals[side] = n;
		} else if (tag === "count" && a !== undefined) {
			const n = natural(b);
			if (n !== null) (side === "src" ? source : target).set(a, n);
		}
	}
	const sourceObjects = totals.src;
	const targetObjects = totals.dst;
	if (sourceObjects === null || targetObjects === null) return null;
	const names = [...new Set([...source.keys(), ...target.keys()])].sort();
	const rows: ImportVerifyRow[] = names.map((name) => {
		const s = source.get(name) ?? null;
		const t = target.get(name) ?? null;
		return { name, source: s, target: t, ok: s !== null && s === t };
	});
	const omitted = Math.max(sourceObjects - source.size, targetObjects - target.size, 0);
	return {
		ok: sourceObjects === targetObjects && rows.every((r) => r.ok),
		objectLabel: OBJECT_LABEL[engine],
		sourceObjects,
		targetObjects,
		rows,
		omitted,
	};
}

/**
 * What an import from a dump file left in the target: the job counted that side only, because a file has no tables to
 * count. Rows list each table or collection with its count; nothing is compared, so nothing can mismatch.
 */
export function buildInventory(
	engine: DatabaseEngine,
	results: readonly string[],
): ImportVerification | null {
	let targetObjects: number | null = null;
	const rows: ImportVerifyRow[] = [];
	for (const line of results) {
		const [tag, side, a, b] = fields(line);
		if (side !== "dst") continue;
		if (tag === "objects") targetObjects = natural(a) ?? targetObjects;
		else if (tag === "count" && a !== undefined) {
			const n = natural(b);
			if (n !== null) rows.push({ name: a, source: null, target: n, ok: true });
		}
	}
	if (targetObjects === null) return null;
	rows.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
	return {
		ok: true,
		objectLabel: OBJECT_LABEL[engine],
		sourceObjects: null,
		targetObjects,
		rows,
		omitted: Math.max(targetObjects - rows.length, 0),
	};
}

/** How many rows of a verification do not match. */
export function mismatchCount(v: ImportVerification): number {
	return v.rows.filter((r) => !r.ok).length;
}
