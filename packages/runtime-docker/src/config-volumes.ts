import { createHash } from "node:crypto";
import { labelsFor, volumeName } from "@wcws/runtime";
import {
	AppError,
	canonicalize,
	type DesiredWorkload,
	effectiveRunAs,
	type WorkloadRef,
} from "@wcws/shared";
import { DOCKER_LABELS } from "./constants";
import type { Engine } from "./engine";
import { buildTar, type TarEntry } from "./tar";

type ConfigVolume = {
	name: string;
	labels: Record<string, string>;
	mountPath: string;
	entries: TarEntry[];
};

function contentHash(desired: DesiredWorkload, index: number): string {
	const mount = desired.spec.configMounts[index];
	const { uid: runAsUser, gid: runAsGroup } = effectiveRunAs(desired.spec);
	const files = [...(mount?.files ?? [])]
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map((f) => [f.name, f.content]);
	return createHash("sha256")
		.update(canonicalize({ files, owner: [runAsUser, runAsGroup] }))
		.digest("hex")
		.slice(0, 8);
}

/**
 * One dedicated volume per config mount, named after its content: a changed file produces a new volume and
 * therefore a changed container config, which rolls the workload. The volumes may hold secrets, so they are
 * labelled with the workload only (never the content) and removed with it.
 */
export function configVolumes(desired: DesiredWorkload, ref: WorkloadRef): ConfigVolume[] {
	const { uid, gid } = effectiveRunAs(desired.spec);
	return desired.spec.configMounts.map((mount, index) => ({
		name: volumeName(ref, `cfg-${index}-${contentHash(desired, index)}`),
		labels: { ...labelsFor(ref), [DOCKER_LABELS.configMount]: String(index) },
		mountPath: mount.mountPath,
		entries: [
			...mount.files.map(
				(f): TarEntry => ({
					type: "file",
					name: f.name,
					mode: 0o440,
					uid,
					gid,
					content: Buffer.from(f.content, "utf8"),
				}),
			),
		],
	}));
}

type ConfigEngine = Pick<Engine, "ensureVolume" | "putArchive" | "runJob" | "volumeInUse">;

/**
 * Creates and fills the config volumes of a revision. A volume that a container already mounts is left alone: it was
 * filled and sealed before that container existed, and the container may be reading it right now, while the engine
 * replaces files by deleting and recreating them. Any other volume (new, or left behind by an interrupted deploy) is
 * (re)filled and sealed, so a half-populated volume is repaired instead of being mounted. Nothing here logs content.
 */
export async function populateConfigVolumes(
	engine: ConfigEngine,
	desired: DesiredWorkload,
	ref: WorkloadRef,
): Promise<void> {
	for (const volume of configVolumes(desired, ref)) {
		await engine.ensureVolume(volume.name, volume.labels);
		if (await engine.volumeInUse(volume.name)) continue;
		await engine.putArchive(volume.name, buildTar(volume.entries));
		await sealConfigVolume(engine, volume.name, desired);
	}
}

/** The root of a new volume is root-owned and open; hand it to the workload user, read and traverse only. */
async function sealConfigVolume(
	engine: ConfigEngine,
	name: string,
	desired: DesiredWorkload,
): Promise<void> {
	const { uid: runAsUser, gid: runAsGroup } = effectiveRunAs(desired.spec);
	// chmod first: once the root is owned by the workload user, root only keeps the right to chmod through FOWNER.
	for (const cmd of [
		["chmod", "0550", "/mnt"],
		["chown", `${runAsUser}:${runAsGroup}`, "/mnt"],
	]) {
		const result = await engine.runJob({
			cmd,
			user: "0:0",
			capAdd: ["CHOWN", "FOWNER"],
			mounts: [{ Type: "volume", Source: name, Target: "/mnt", ReadOnly: false }],
			timeoutMs: 60_000,
		});
		if (result.exitCode !== 0) {
			throw new AppError("RUNTIME_ERROR", "Could not prepare a config volume.");
		}
	}
}
