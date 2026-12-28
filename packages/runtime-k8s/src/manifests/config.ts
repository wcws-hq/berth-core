import { createHash } from "node:crypto";
import type { V1ConfigMap, V1Secret, V1Volume, V1VolumeMount } from "@kubernetes/client-node";
import {
	AppError,
	CONFIG_FILE_NAME_RE,
	CONFIG_MOUNTS_MAX_BYTES,
	canonicalize,
	type DesiredWorkload,
	type ResolvedConfigMount,
} from "@wcws/shared";
import { OBJECT_KIND_LABEL, OBJECT_KINDS, objectLabels, objectNames } from "../names";
import { namespaceOf, refOf } from "./ref";

/** Files are group readable only: the pod's fsGroup is the container's group. */
const CONFIG_FILE_MODE = 0o440;

export type ConfigObject =
	| { kind: "ConfigMap"; object: V1ConfigMap }
	| { kind: "Secret"; object: V1Secret };

function mountDigest(mount: ResolvedConfigMount): string {
	const files = [...mount.files]
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map((f) => [f.name, f.content, f.secret]);
	return createHash("sha256").update(canonicalize(files)).digest("hex");
}

/** Refuses what the structured spec should already have excluded. Messages never carry file contents. */
function assertConfigMounts(mounts: readonly ResolvedConfigMount[]): void {
	let total = 0;
	const paths = new Set<string>();
	for (const mount of mounts) {
		if (paths.has(mount.mountPath)) {
			throw new AppError("BAD_REQUEST", `config mount path ${mount.mountPath} is used twice`);
		}
		paths.add(mount.mountPath);
		for (const file of mount.files) {
			if (!CONFIG_FILE_NAME_RE.test(file.name) || file.name === "." || file.name === "..") {
				throw new AppError(
					"BAD_REQUEST",
					`config file name ${JSON.stringify(file.name)} is not allowed`,
				);
			}
			total += Buffer.byteLength(file.content, "utf8");
		}
	}
	if (total > CONFIG_MOUNTS_MAX_BYTES) {
		throw new AppError(
			"BAD_REQUEST",
			`config files exceed ${CONFIG_MOUNTS_MAX_BYTES} bytes in total`,
		);
	}
}

/** One ConfigMap or Secret per mount, named with a content hash so changed content is a new object. */
export function buildConfigObjects(desired: DesiredWorkload): ConfigObject[] {
	assertConfigMounts(desired.spec.configMounts);
	const ref = refOf(desired);
	return desired.spec.configMounts.map((mount, index): ConfigObject => {
		const metadata = {
			name: objectNames.configObject(ref, index, mountDigest(mount).slice(0, 12)),
			namespace: namespaceOf(ref),
			labels: { ...objectLabels(ref), [OBJECT_KIND_LABEL]: OBJECT_KINDS.config },
		};
		// A mount that carries any secret file becomes a Secret as a whole; there is no per-file split.
		if (mount.files.some((f) => f.secret)) {
			return {
				kind: "Secret",
				object: {
					apiVersion: "v1",
					kind: "Secret",
					metadata,
					type: "Opaque",
					data: Object.fromEntries(
						mount.files.map((f) => [f.name, Buffer.from(f.content, "utf8").toString("base64")]),
					),
				},
			};
		}
		return {
			kind: "ConfigMap",
			object: {
				apiVersion: "v1",
				kind: "ConfigMap",
				metadata,
				data: Object.fromEntries(mount.files.map((f) => [f.name, f.content])),
			},
		};
	});
}

/** Names of the objects the current spec needs, per kind: what pruning must keep. */
export function configObjectNames(desired: DesiredWorkload): {
	configMaps: Set<string>;
	secrets: Set<string>;
} {
	const configMaps = new Set<string>();
	const secrets = new Set<string>();
	for (const c of buildConfigObjects(desired)) {
		(c.kind === "ConfigMap" ? configMaps : secrets).add(c.object.metadata?.name ?? "");
	}
	return { configMaps, secrets };
}

/** Pod template annotation value: changes whenever any mount's files or path change, so pods roll. */
export function configPodHash(mounts: readonly ResolvedConfigMount[]): string | undefined {
	if (mounts.length === 0) return undefined;
	const digest = createHash("sha256");
	for (const mount of mounts) digest.update(`${mount.mountPath}\0${mountDigest(mount)}\n`);
	return digest.digest("hex").slice(0, 16);
}

/** Read-only mounts and their volumes. Volume sources are named after the same hash as the objects. */
export function configVolumes(desired: DesiredWorkload): {
	mounts: V1VolumeMount[];
	volumes: V1Volume[];
} {
	const objects = buildConfigObjects(desired);
	const mounts: V1VolumeMount[] = [];
	const volumes: V1Volume[] = [];
	desired.spec.configMounts.forEach((mount, index) => {
		const object = objects[index];
		if (!object) return;
		const name = `wcws-cfg-${index}`;
		const source = object.object.metadata?.name ?? "";
		mounts.push({ name, mountPath: mount.mountPath, readOnly: true });
		volumes.push(
			object.kind === "Secret"
				? { name, secret: { secretName: source, defaultMode: CONFIG_FILE_MODE } }
				: { name, configMap: { name: source, defaultMode: CONFIG_FILE_MODE } },
		);
	});
	return { mounts, volumes };
}
