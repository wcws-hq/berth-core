import {
	CONFIG_FILE_NAME_RE,
	CONFIG_MOUNTS_MAX_BYTES,
	FORBIDDEN_MOUNT_PREFIXES,
	MAX_CONFIG_FILES_PER_MOUNT,
	MAX_CONFIG_MOUNTS,
} from "@wcws/shared";
import type { FieldIssue } from "./issues";
import type { SpecForm } from "./spec-form";

export { CONFIG_MOUNTS_MAX_BYTES, MAX_CONFIG_FILES_PER_MOUNT, MAX_CONFIG_MOUNTS };

const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

function isUnder(path: string, prefix: string): boolean {
	return path === prefix || path.startsWith(`${prefix}/`);
}

const normalise = (path: string): string => {
	const trimmed = path.trim();
	return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
};

export function isForbiddenMountPath(path: string): boolean {
	const p = normalise(path);
	return FORBIDDEN_MOUNT_PREFIXES.some((prefix) => isUnder(p, prefix));
}

/**
 * Bytes the plain files and the new secret contents of the form add up to. Stored secret files
 * are not counted: their content is not known here.
 */
export function configBytes(f: Pick<SpecForm, "configMounts">): number {
	let total = 0;
	for (const m of f.configMounts) for (const file of m.files) total += byteLength(file.content);
	return total;
}

/** "312 B" under a KiB, then KiB with one decimal until it is a round enough number. */
export function formatKiB(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const kib = bytes / 1024;
	return `${kib >= 10 || Number.isInteger(kib) ? Math.round(kib) : kib.toFixed(1)} KiB`;
}

/** The file path a file ends up at inside the container. */
export const filePathOf = (mountPath: string, name: string): string =>
	`${normalise(mountPath).replace(/\/$/, "")}/${name}`;

/** Mount path rules the schema does not cover: forbidden prefixes, overlaps, file names, total size. */
export function configMountIssues(f: SpecForm): FieldIssue[] {
	const out: FieldIssue[] = [];
	const err = (path: string, message: string) =>
		out.push({ path, message, severity: "error", origin: "form" });
	const taken: { path: string; label: string }[] = f.volumes
		.filter((v) => v.mountPath.trim() !== "")
		.map((v) => ({
			path: normalise(v.mountPath),
			label: `volume ${v.name.trim() || "(unnamed)"}`,
		}));
	f.configMounts.forEach((m, i) => {
		const at = `configMounts.${i}.mountPath`;
		const path = normalise(m.mountPath);
		if (path !== "" && path.startsWith("/")) {
			if (isForbiddenMountPath(path)) err(at, `Mounting files at ${path} is not allowed.`);
			const overlap = taken.find((t) => isUnder(path, t.path) || isUnder(t.path, path));
			if (overlap) {
				err(at, `${path} overlaps ${overlap.label} (${overlap.path}). Mounts cannot be nested.`);
			}
			taken.push({ path, label: `config mount ${i + 1}` });
		}
		m.files.forEach((file, j) => {
			const name = file.name.trim();
			if (name === "") {
				err(`configMounts.${i}.files.${j}.name`, "Required.");
				return;
			}
			if (!CONFIG_FILE_NAME_RE.test(name)) {
				err(
					`configMounts.${i}.files.${j}.name`,
					"Use letters, digits, dot, dash and underscore (up to 128). No slashes: a file name only.",
				);
			} else if (name === "." || name === "..") {
				err(`configMounts.${i}.files.${j}.name`, "A file cannot be named . or ..");
			}
		});
	});
	const bytes = configBytes(f);
	if (bytes > CONFIG_MOUNTS_MAX_BYTES) {
		err(
			"configMounts",
			`Config files total ${formatKiB(bytes)}, over the limit of ${CONFIG_MOUNTS_MAX_BYTES / 1024} KiB.`,
		);
	}
	return out;
}
