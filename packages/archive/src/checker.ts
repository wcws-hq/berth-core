import { posix } from "node:path";
import { AppError, ARCHIVE_LIMITS, type ArchiveLimits } from "@wcws/shared";

export type EntryKind = "file" | "dir" | "symlink" | "hardlink";

export type RawEntry = {
	/** Path as stored in the archive. */
	name: string;
	kind: EntryKind;
	/** Declared uncompressed size (0 for anything but files). */
	size: number;
	/** Symlink or hardlink target as stored. */
	linkTarget?: string | null;
	/** Permission and special bits as stored. */
	mode?: number;
};

export type CheckedEntry = {
	/** Normalized: relative, forward slashes, no `.` or `..`, no trailing slash. */
	path: string;
	kind: EntryKind;
	size: number;
	linkTarget: string | null;
};

export type CheckerPolicy = {
	limits: ArchiveLimits;
	/** `inside`: a symlink must resolve inside the archive root. `any`: absolute targets are kept (volume data). */
	symlinks: "inside" | "any";
	/** Refuse setuid, setgid and sticky bits (uploaded sources and restored volumes never need them). */
	rejectSpecialModes: boolean;
	/**
	 * With `rejectSpecialModes`, still accept setgid and sticky bits on directories. They grant nothing (a shared
	 * directory such as a tmp dir carries them) but a volume backup of such a directory must be restorable.
	 */
	allowSpecialDirModes: boolean;
	/** Refuse names that differ only in letter case, which collide on case-insensitive file systems. */
	caseCollisions: "reject" | "allow";
};

export const UPLOAD_POLICY: CheckerPolicy = {
	limits: { ...ARCHIVE_LIMITS },
	symlinks: "inside",
	rejectSpecialModes: true,
	allowSpecialDirModes: false,
	caseCollisions: "reject",
};

/**
 * Restored volume data: bounded only by sanity (a volume can be large), absolute symlink targets are data
 * (they resolve inside the workload's own file system, and nothing is ever written through them), setuid and
 * setgid files are refused (directories may keep setgid and sticky), and names that differ in case are fine
 * on a Linux volume.
 */
export const VOLUME_POLICY: CheckerPolicy = {
	limits: {
		maxEntries: 20_000_000,
		maxExpandedBytes: 2 ** 44,
		maxFileBytes: 2 ** 44,
		maxPathBytes: 4096,
		maxDepth: 256,
		maxRatio: Number.MAX_SAFE_INTEGER,
		ratioFloorBytes: Number.MAX_SAFE_INTEGER,
	},
	symlinks: "any",
	rejectSpecialModes: true,
	allowSpecialDirModes: true,
	caseCollisions: "allow",
};

export function fail(message: string): AppError {
	return new AppError("BAD_REQUEST", `The archive is not acceptable: ${message}`);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * Turns a stored name into a safe relative path, or throws. Absolute paths, drive letters, backslashes,
 * `..`, control characters and over-long or over-deep paths are refused; `./` prefixes and doubled slashes are tidied.
 * Returns null for the archive root itself (`.` or `./`).
 */
export function normalizeEntryPath(raw: string, limits: ArchiveLimits): string | null {
	if (CONTROL_RE.test(raw)) throw fail("a path contains a control character");
	if (raw.includes("\\")) throw fail(`the path "${show(raw)}" contains a backslash`);
	if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
		throw fail(`the path "${show(raw)}" is absolute`);
	}
	const parts: string[] = [];
	for (const part of raw.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") throw fail(`the path "${show(raw)}" climbs out of the archive`);
		parts.push(part);
	}
	if (parts.length === 0) return null;
	if (parts.length > limits.maxDepth) throw fail(`the path "${show(raw)}" is nested too deeply`);
	const path = parts.join("/");
	if (Buffer.byteLength(path) > limits.maxPathBytes) throw fail("a path is too long");
	return path;
}

function show(value: string): string {
	const cut = value.length > 80 ? `${value.slice(0, 77)}...` : value;
	return cut.replace(CONTROL_RE, "?");
}

/**
 * A relative link target resolved against the directory of the link. Returns the normalized path inside
 * the archive, or null when it leaves the root (or is absolute).
 */
export function resolveLinkInside(linkPath: string, target: string): string | null {
	if (target === "" || target.includes("\0") || target.includes("\\")) return null;
	if (target.startsWith("/") || /^[A-Za-z]:/.test(target)) return null;
	const joined = posix.normalize(posix.join(posix.dirname(linkPath), target));
	if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) return null;
	return joined === "." ? "" : joined;
}

/**
 * Stateful policy for one archive: path rules, caps on entry count and expanded size, duplicate and
 * case-collision detection, and the rule that no entry may be written below a symlink or a file.
 */
export class EntryChecker {
	private count = 0;
	private expanded = 0;
	private readonly kinds = new Map<string, EntryKind>();
	private readonly folded = new Map<string, string>();

	constructor(private readonly policy: CheckerPolicy = UPLOAD_POLICY) {}

	get entries(): number {
		return this.count;
	}

	get expandedBytes(): number {
		return this.expanded;
	}

	/** Returns the checked entry, or null for the root directory entry (nothing to create). */
	check(entry: RawEntry): CheckedEntry | null {
		const { limits } = this.policy;
		const path = normalizeEntryPath(entry.name, limits);
		if (entry.kind === "dir" && path === null) return null;
		if (path === null) throw fail("an entry has no name");
		if (this.policy.rejectSpecialModes && entry.mode !== undefined) {
			const forbidden = entry.kind === "dir" && this.policy.allowSpecialDirModes ? 0o4000 : 0o7000;
			if ((entry.mode & forbidden) !== 0) {
				throw fail(`"${show(path)}" has setuid, setgid or sticky bits`);
			}
		}
		if (++this.count > limits.maxEntries) {
			throw fail(`it holds more than ${limits.maxEntries} entries`);
		}
		const size = entry.kind === "file" ? entry.size : 0;
		if (size > limits.maxFileBytes)
			throw fail(`"${show(path)}" is larger than the file size limit`);
		this.expanded += size;
		if (this.expanded > limits.maxExpandedBytes) {
			throw fail("it expands to more than the allowed total size");
		}

		if (this.kinds.has(path)) throw fail(`"${show(path)}" appears twice`);
		if (this.policy.caseCollisions === "reject") {
			const key = path.toLowerCase();
			const other = this.folded.get(key);
			if (other !== undefined)
				throw fail(`"${show(path)}" and "${show(other)}" differ only in case`);
			this.folded.set(key, path);
		}
		// Nothing may sit below a file or a link: that is how an entry is made to land outside the root.
		const segments = path.split("/");
		for (let i = 1; i < segments.length; i++) {
			const ancestor = segments.slice(0, i).join("/");
			const kind = this.kinds.get(ancestor);
			if (kind !== undefined && kind !== "dir") {
				throw fail(
					`"${show(path)}" is written below "${show(ancestor)}", which is not a directory`,
				);
			}
		}

		let linkTarget: string | null = null;
		if (entry.kind === "symlink") {
			const target = entry.linkTarget ?? "";
			if (target === "" || target.includes("\0"))
				throw fail(`the link "${show(path)}" has no target`);
			if (Buffer.byteLength(target) > limits.maxPathBytes * 2)
				throw fail("a link target is too long");
			if (this.policy.symlinks === "inside" && resolveLinkInside(path, target) === null) {
				throw fail(`the link "${show(path)}" points outside the archive`);
			}
			linkTarget = target;
		} else if (entry.kind === "hardlink") {
			const target = normalizeEntryPath(entry.linkTarget ?? "", limits);
			if (target === null || this.kinds.get(target) !== "file") {
				throw fail(`the hard link "${show(path)}" does not point at an earlier file`);
			}
			linkTarget = target;
		}
		this.kinds.set(path, entry.kind);
		return { path, kind: entry.kind, size, linkTarget };
	}
}
