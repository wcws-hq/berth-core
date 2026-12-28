import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import dockerignore, { type Ignore } from "@balena/dockerignore";
import { AppError } from "@wcws/shared";
import { pack as tarPack } from "tar-fs";
import { type BuildLimits, getLimits } from "./limits";

export type DockerIgnore = {
	matcher: Ignore;
	/** Directories can only be pruned when no `!` pattern might re-include something inside them. */
	hasNegation: boolean;
};

export type TarFile = { name: string; content: string };

export type ContextPlan = {
	/** Paths relative to the walk start, in deterministic order. */
	entries: string[];
	fileCount: number;
	totalBytes: number;
};

/**
 * Parses `.dockerignore` from the context root. A symlinked `.dockerignore`
 * that points outside the checkout is treated as absent rather than followed.
 */
export async function readDockerIgnore(root: string): Promise<DockerIgnore> {
	const matcher = dockerignore({ ignorecase: false });
	const file = path.join(root, ".dockerignore");
	let text = "";
	try {
		const stat = await lstat(file);
		if (stat.isFile() || (stat.isSymbolicLink() && isInside(root, await realpath(file)))) {
			text = await readFile(file, "utf8");
		}
	} catch {
		// No .dockerignore: everything is included.
	}
	matcher.add(text);
	const hasNegation = text.split("\n").some((l) => l.trim().startsWith("!"));
	return { matcher, hasNegation };
}

function isInside(root: string, candidate: string): boolean {
	return candidate === root || candidate.startsWith(root + path.sep);
}

export type PlanOptions = {
	/** Context root: `.dockerignore` patterns are relative to it. */
	root: string;
	/** Directory to enumerate; the context root itself unless a sub-directory is published. */
	start: string;
	ignore: DockerIgnore;
	/** Paths relative to `root` (files or directories) that are always included, as Docker does for the Dockerfile. */
	always: readonly string[];
	/** Defaults to the process-wide limits. */
	limits?: Pick<BuildLimits, "maxContextFiles" | "maxRepoBytes">;
};

/**
 * Lists what goes into the build context, applying `.dockerignore` with Docker
 * semantics, dropping every `.git`, and enforcing file-count and size limits.
 */
export async function planContext(opts: PlanOptions): Promise<ContextPlan> {
	const limits = opts.limits ?? getLimits();
	const isForced = (rel: string) =>
		opts.always.some((a) => rel === a || rel.startsWith(`${a}/`) || a.startsWith(`${rel}/`));
	const entries: string[] = [];
	let totalBytes = 0;

	const walk = async (abs: string): Promise<boolean> => {
		const rel = path.relative(opts.root, abs).split(path.sep).join("/");
		const children = (await readdir(abs, { withFileTypes: true })).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
		let included = false;
		for (const child of children) {
			if (child.name === ".git") continue;
			const childAbs = path.join(abs, child.name);
			const childRel = rel === "" ? child.name : `${rel}/${child.name}`;
			const ignored = !isForced(childRel) && opts.ignore.matcher.ignores(childRel);
			const startRel = path.relative(opts.start, childAbs).split(path.sep).join("/");
			if (child.isDirectory()) {
				if (ignored && !opts.ignore.hasNegation) continue;
				const hadContent = await walk(childAbs);
				included ||= hadContent;
				if (!hadContent && !ignored) {
					entries.push(startRel);
					included = true;
				}
			} else if (child.isFile() || child.isSymbolicLink()) {
				if (ignored) continue;
				const stat = await lstat(childAbs);
				totalBytes += stat.size;
				if (entries.length >= limits.maxContextFiles) {
					throw new AppError("POLICY_VIOLATION", "build context has too many files");
				}
				if (totalBytes > limits.maxRepoBytes) {
					throw new AppError("POLICY_VIOLATION", "build context is larger than the size limit");
				}
				entries.push(startRel);
				included = true;
			}
		}
		return included;
	};

	await walk(opts.start);
	return { entries, fileCount: entries.length, totalBytes };
}

export type PackOptions = {
	/** Directory the plan was computed for. */
	dir: string;
	entries: readonly string[];
	/** Generated files appended to the archive. */
	extras?: readonly TarFile[];
	/** Directory prefix applied to every planned entry (not to extras). */
	prefix?: string;
};

/** Context archive: files readable by any user, no host uid/gid, no `.git`. */
export function packContext(opts: PackOptions): Readable {
	const extras = opts.extras ?? [];
	return tarPack(opts.dir, {
		entries: [...opts.entries],
		// Entries are already filtered; stop tar-fs from descending into directories itself.
		ignore: () => true,
		finalize: false,
		map(header) {
			if (opts.prefix) header.name = `${opts.prefix}/${header.name}`;
			header.uid = 0;
			header.gid = 0;
			header.mode |= header.type === "directory" ? 0o555 : 0o444;
			return header;
		},
		finish(pack) {
			for (const file of extras) pack.entry({ name: file.name, mode: 0o644 }, file.content);
			pack.finalize();
		},
	});
}

/** Archive made only of generated files. */
export function packFiles(files: readonly TarFile[]): Readable {
	return packContext({ dir: os.tmpdir(), entries: [], extras: files });
}
