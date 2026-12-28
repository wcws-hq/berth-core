import { open } from "node:fs/promises";
import type { ArchiveLimits, UploadFormat, UploadSummary } from "@wcws/shared";
import { type CheckedEntry, EntryChecker, fail, UPLOAD_POLICY } from "./checker";
import { extractTar, gunzipLimited, listTar } from "./tar-io";
import { checkedZipEntries, extractZip } from "./zip";

/** Recognises the two accepted containers by their first bytes. Returns null for anything else. */
export function sniffFormat(head: Buffer): UploadFormat | null {
	if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b) {
		const kind = head.readUInt16LE(2);
		// Local file header, or the end-of-archive record of an empty zip.
		if (kind === 0x0403 || kind === 0x0605) return "zip";
	}
	if (head.length >= 3 && head[0] === 0x1f && head[1] === 0x8b && head[2] === 0x08) return "tar.gz";
	return null;
}

export async function sniffFile(file: string): Promise<UploadFormat | null> {
	const handle = await open(file, "r");
	try {
		const head = Buffer.alloc(8);
		const { bytesRead } = await handle.read(head, 0, 8, 0);
		return sniffFormat(head.subarray(0, bytesRead));
	} finally {
		await handle.close();
	}
}

const PREVIEW_MAX = 50;

type Collected = {
	entries: number;
	preview: UploadSummary["preview"];
	topLevel: Set<string>;
	paths: Set<string>;
};

function collect(into: Collected, entry: CheckedEntry): void {
	into.topLevel.add(entry.path.split("/")[0] ?? "");
	into.entries++;
	if (entry.kind === "file" || entry.kind === "dir") into.paths.add(entry.path);
	if (into.preview.length < PREVIEW_MAX && !entry.path.includes("/")) {
		into.preview.push({ path: entry.path, size: entry.size, dir: entry.kind === "dir" });
	}
}

/**
 * Validates an uploaded archive against the safety rules and describes it, without extracting anything.
 * Throws `BAD_REQUEST` for anything unsafe. Entries are counted and sized from what the archive declares;
 * the agent enforces the same limits again on what it really writes.
 */
export async function inspectArchive(
	file: string,
	format: UploadFormat,
	limits: ArchiveLimits = UPLOAD_POLICY.limits,
): Promise<Omit<UploadSummary, "uploadId" | "sha256" | "size" | "format">> {
	const checker = new EntryChecker({ ...UPLOAD_POLICY, limits });
	const found: Collected = { entries: 0, preview: [], topLevel: new Set(), paths: new Set() };
	if (format === "zip") {
		for await (const { entry } of checkedZipEntries(file, limits, checker)) collect(found, entry);
	} else {
		await listTar(gunzipLimited(file, limits), checker, (entry) => collect(found, entry));
	}
	if (found.entries === 0) throw fail("it contains no files");
	const only = found.topLevel.size === 1 ? [...found.topLevel][0] : undefined;
	const rootDir =
		only !== undefined && [...found.paths].some((p) => p.startsWith(`${only}/`)) ? only : null;
	const base = rootDir === null ? "" : `${rootDir}/`;
	return {
		entries: found.entries,
		preview: found.preview,
		detected: {
			dockerfile: found.paths.has(`${base}Dockerfile`),
			packageJson: found.paths.has(`${base}package.json`),
			indexHtml: found.paths.has(`${base}index.html`),
			rootDir,
		},
	};
}

/**
 * Extracts a validated-in-principle archive into `dest` (an empty directory the caller created and owns).
 * Everything is checked again while writing; any violation throws and the caller discards `dest`.
 */
export async function extractArchive(
	file: string,
	format: UploadFormat,
	dest: string,
	opts: { limits?: ArchiveLimits; signal?: AbortSignal } = {},
): Promise<{ files: number; bytes: number }> {
	const limits = opts.limits ?? UPLOAD_POLICY.limits;
	const checker = new EntryChecker({ ...UPLOAD_POLICY, limits });
	if (format === "zip") return extractZip(file, dest, limits, checker, opts.signal);
	return extractTar(gunzipLimited(file, limits), dest, checker, opts.signal);
}
