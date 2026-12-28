import { CONFIG_FILE_NAME_RE } from "@wcws/shared";
import { type Context, type Dict, interpolateOrThrow, isDict, unsupported } from "./context";
import type { Resolved } from "./interpolate";

/**
 * Upstream blueprints write config files next to the compose file (`[[config.mounts]]`) and bind-mount
 * them from `../files/...`. Bind mounts are not allowed, so each one becomes a read-only config mount.
 *
 * A config mount always replaces the whole container directory, so it hides every file the image ships
 * there. That is only faithful when the blueprint itself owns the directory, hence two rules:
 *  - a directory bind (`../files/<dir>:/path`) is supported: the blueprint declares the full contents;
 *  - a single-file bind (`../files/x.conf:/dir/x.conf`) is supported only when `/dir` is a dedicated
 *    config directory (DEDICATED_DIRS); for image directories such as /etc/<app> or /usr/local/etc/php/conf.d
 *    we cannot know which other files the app needs, so the template is rejected with that reason.
 * Files are flat (no nested paths), never executable, and files of one blueprint directory are not split
 * across several mounts.
 */
const FILES_PREFIX = "../files/";
const DEDICATED_DIRS = new Set(["/config", "/conf", "/configs", "/docker-entrypoint-initdb.d"]);

export type ConfigMountDraft = {
	mountPath: string;
	files: Array<{ name: string; content: Resolved }>;
};

type FileBind = { source: string; target: string };

function parseBind(ctx: Context, where: string, raw: unknown): FileBind | null {
	if (isDict(raw)) {
		if (raw.type !== "bind") return null;
		const source = interpolateOrThrow(ctx, String(raw.source ?? ""), where).text;
		return source.startsWith(FILES_PREFIX)
			? { source, target: interpolateOrThrow(ctx, String(raw.target ?? ""), where).text }
			: null;
	}
	const parts = interpolateOrThrow(ctx, String(raw), where).text.split(":");
	const source = parts[0] ?? "";
	return source.startsWith(FILES_PREFIX) && parts.length >= 2
		? { source, target: parts[1] ?? "" }
		: null;
}

/** Splits `def.volumes` into the `../files/` binds (converted) and everything else (left to parseVolumes). */
export function extractConfigMounts(
	ctx: Context,
	service: string,
	def: Dict,
): { def: Dict; mounts: ConfigMountDraft[] } {
	const where = `${service}.volumes`;
	const rest: unknown[] = [];
	const binds: FileBind[] = [];
	for (const raw of Array.isArray(def.volumes) ? def.volumes : []) {
		const bind = parseBind(ctx, where, raw);
		if (bind) binds.push(bind);
		else rest.push(raw);
	}
	if (binds.length === 0) return { def, mounts: [] };

	const byDir = new Map<string, ConfigMountDraft>();
	for (const bind of binds) {
		const rel = bind.source.slice(FILES_PREFIX.length).replace(/\/+$/, "");
		const target = bind.target.replace(/\/+$/, "");
		if (rel === "" || rel.split("/").some((p) => p === "" || p === "." || p === "..")) {
			unsupported(
				ctx,
				where,
				`bind mount "${bind.source}" is not a path inside the blueprint files`,
			);
		}
		if (!target.startsWith("/") || target === "") {
			unsupported(ctx, where, `bind mount target "${bind.target}" must be an absolute path`);
		}
		const single = ctx.configFiles.find((f) => f.path === rel);
		const inDir = ctx.configFiles.filter((f) => f.path.startsWith(`${rel}/`));
		let mountPath: string;
		let files: Array<{ name: string; content: Resolved }>;
		if (single) {
			const slash = target.lastIndexOf("/");
			mountPath = slash === 0 ? "/" : target.slice(0, slash);
			if (!DEDICATED_DIRS.has(mountPath)) {
				unsupported(
					ctx,
					where,
					`the file ${target} would need a mount of the whole directory ${mountPath}, which would hide the other files of the image there; only whole-directory mounts and the dedicated directories ${[...DEDICATED_DIRS].join(", ")} are supported`,
				);
			}
			files = [{ name: target.slice(slash + 1), content: single.content }];
		} else if (inDir.length > 0) {
			mountPath = target;
			files = inDir.map((f) => ({ name: f.path.slice(rel.length + 1), content: f.content }));
		} else {
			unsupported(
				ctx,
				where,
				`bind mount "${bind.source}" does not match a file written by the template's config.mounts (named volumes only)`,
			);
		}
		for (const f of files) {
			if (f.name.includes("/")) {
				unsupported(
					ctx,
					where,
					`config file "${rel}/${f.name}" is nested; only flat files directly inside the mounted directory are supported`,
				);
			}
			if (!CONFIG_FILE_NAME_RE.test(f.name) || f.name === "." || f.name === "..") {
				unsupported(ctx, where, `config file name "${f.name}" is not a valid flat file name`);
			}
			if (f.name.endsWith(".sh")) {
				unsupported(
					ctx,
					where,
					`config file "${f.name}" is a script; config mounts are not executable`,
				);
			}
		}
		const existing = byDir.get(mountPath);
		if (existing) {
			if (!single) unsupported(ctx, where, `${mountPath} is mounted twice in one service`);
			for (const f of files) {
				if (existing.files.some((e) => e.name === f.name)) {
					unsupported(ctx, where, `config file "${f.name}" is mounted twice in ${mountPath}`);
				}
			}
			existing.files.push(...files);
		} else {
			byDir.set(mountPath, { mountPath, files });
		}
	}
	return { def: { ...def, volumes: rest }, mounts: [...byDir.values()] };
}
