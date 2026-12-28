import { constants, createWriteStream, type WriteStream } from "node:fs";
import { link, lstat, mkdir, open, symlink } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { AppError } from "@wcws/shared";
import type { CheckedEntry } from "./checker";

function isCode(err: unknown, code: string): boolean {
	return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

/**
 * Writes checked entries below one root directory. The checker has already refused unsafe names; this
 * is the second wall: every directory on the way down is looked at with `lstat` (a symlink or a file in
 * the way is an error), files are opened exclusively without following links, and special mode bits are dropped.
 */
export class FsSink {
	private readonly root: string;
	private readonly verified = new Set<string>();
	files = 0;
	bytes = 0;

	constructor(root: string) {
		this.root = resolve(root);
	}

	private target(path: string): string {
		const full = resolve(this.root, path);
		if (!full.startsWith(`${this.root}${sep}`)) {
			throw new AppError(
				"BAD_REQUEST",
				"The archive is not acceptable: an entry escapes the target.",
			);
		}
		return full;
	}

	/** Makes sure every directory above `path` exists as a real directory. */
	private async parents(path: string): Promise<void> {
		const segments = path.split("/").slice(0, -1);
		let current = "";
		for (const segment of segments) {
			current = current === "" ? segment : `${current}/${segment}`;
			if (this.verified.has(current)) continue;
			const full = this.target(current);
			const info = await lstat(full).catch((err: unknown) => {
				if (isCode(err, "ENOENT")) return null;
				throw err;
			});
			if (info === null) await mkdir(full, { mode: 0o700 });
			else if (!info.isDirectory()) {
				throw new AppError(
					"BAD_REQUEST",
					"The archive is not acceptable: an entry is written below something that is not a directory.",
				);
			}
			this.verified.add(current);
		}
	}

	async directory(entry: CheckedEntry, mode: number): Promise<void> {
		await this.parents(entry.path);
		const full = this.target(entry.path);
		const info = await lstat(full).catch((err: unknown) => {
			if (isCode(err, "ENOENT")) return null;
			throw err;
		});
		if (info === null) await mkdir(full, { mode: (mode & 0o777) | 0o700 });
		else if (!info.isDirectory()) {
			throw new AppError(
				"BAD_REQUEST",
				"The archive is not acceptable: a directory name is already a file.",
			);
		}
		this.verified.add(entry.path);
	}

	/** Opens a new regular file for writing. The caller writes the body and closes the stream. */
	async file(entry: CheckedEntry, mode: number): Promise<WriteStream> {
		await this.parents(entry.path);
		const full = this.target(entry.path);
		const handle = await open(
			full,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			(mode & 0o777) | 0o600,
		);
		this.files++;
		return createWriteStream(full, { fd: handle, autoClose: true });
	}

	async symlink(entry: CheckedEntry): Promise<void> {
		await this.parents(entry.path);
		await symlink(entry.linkTarget ?? "", this.target(entry.path));
	}

	async hardlink(entry: CheckedEntry): Promise<void> {
		await this.parents(entry.path);
		await link(this.target(entry.linkTarget ?? ""), this.target(entry.path));
	}
}
