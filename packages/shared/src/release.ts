import { z } from "zod";

/**
 * The release manifest: the one document the update system trusts. A release publisher signs the exact bytes of
 * `release.json` with an offline Ed25519 key and publishes `release.json.sig` (base64) next to it. Everything else
 * (artifact names, sizes, SHA-256 digests, notes) is read from the signed bytes only, never from the transport.
 * The host updater (deploy/release/wcws-updater.sh) enforces the same rules in shell; keep the two in step.
 */

const MIB = 1024 * 1024;

export const RELEASE_SCHEMA_VERSION = 1;
export const RELEASE_PRODUCT = "wcws-control";
export const RELEASE_MANIFEST_FILE = "release.json";
export const RELEASE_SIGNATURE_FILE = "release.json.sig";
export const RELEASE_CHANNELS = ["stable", "beta"] as const;
export const ReleaseChannelSchema = z.enum(RELEASE_CHANNELS);
export type ReleaseChannel = z.infer<typeof ReleaseChannelSchema>;

/** A manifest or signature larger than this is refused before it is parsed. */
export const RELEASE_MANIFEST_MAX_BYTES = 256 * 1024;
export const RELEASE_SIGNATURE_MAX_BYTES = 4 * 1024;
/** Per-kind size ceiling for a published artifact; the signed size must also be at or below it. */
export const RELEASE_ARTIFACT_MAX_BYTES = { control: 2048 * MIB, agent: 512 * MIB } as const;

export const RELEASE_ARTIFACT_KINDS = ["control", "agent"] as const;
export type ReleaseArtifactKind = (typeof RELEASE_ARTIFACT_KINDS)[number];

const SEMVER_RE =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/** `1.4.0` or `1.5.0-beta.2`. No build metadata and no leading `v`. */
export const SemverSchema = z
	.string()
	.max(64)
	.regex(SEMVER_RE, "must be a semantic version such as 1.4.0 or 1.5.0-beta.2");

type Semver = { core: [number, number, number]; pre: string[] };

export function parseSemver(version: string): Semver | null {
	const m = SEMVER_RE.exec(version);
	if (!m) return null;
	return {
		core: [Number(m[1]), Number(m[2]), Number(m[3])],
		pre: m[4] ? m[4].split(".") : [],
	};
}

const NUMERIC = /^\d+$/;

/** Semver precedence: negative when `a` is older than `b`. Throws on a string that is not a version. */
export function compareVersions(a: string, b: string): number {
	const x = parseSemver(a);
	const y = parseSemver(b);
	if (!x || !y) throw new RangeError(`not a semantic version: ${x ? b : a}`);
	for (let i = 0; i < 3; i++) {
		const d = (x.core[i] as number) - (y.core[i] as number);
		if (d !== 0) return d < 0 ? -1 : 1;
	}
	// A version without a pre-release is newer than the same core with one.
	if (x.pre.length === 0 || y.pre.length === 0) {
		return x.pre.length === y.pre.length ? 0 : x.pre.length === 0 ? 1 : -1;
	}
	const n = Math.max(x.pre.length, y.pre.length);
	for (let i = 0; i < n; i++) {
		const p = x.pre[i];
		const q = y.pre[i];
		if (p === undefined) return -1;
		if (q === undefined) return 1;
		if (p === q) continue;
		const pn = NUMERIC.test(p);
		const qn = NUMERIC.test(q);
		if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
		if (pn !== qn) return pn ? -1 : 1;
		return p < q ? -1 : 1;
	}
	return 0;
}

export const ReleaseArtifactSchema = z.object({
	kind: z.enum(RELEASE_ARTIFACT_KINDS),
	/** A file name next to the manifest; never a path or URL, so a manifest cannot point a fetch elsewhere. */
	name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
	size: z.number().int().min(1),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ReleaseArtifact = z.infer<typeof ReleaseArtifactSchema>;

export const ReleaseManifestSchema = z
	.object({
		schema: z.literal(RELEASE_SCHEMA_VERSION),
		product: z.literal(RELEASE_PRODUCT),
		version: SemverSchema,
		channel: ReleaseChannelSchema,
		publishedAt: z.iso.datetime(),
		/** After this instant the manifest is refused, so a captured old manifest cannot be replayed forever. */
		expiresAt: z.iso.datetime().optional(),
		/** The oldest installed version that may upgrade straight to this one ("0.0.0" for any). */
		minimumFromVersion: SemverSchema,
		/** A security or compatibility fix the operator should not postpone. */
		critical: z.boolean().default(false),
		notes: z.string().max(20_000),
		migrationNotes: z.string().max(10_000),
		artifacts: z.array(ReleaseArtifactSchema).min(1).max(16),
	})
	.strict()
	.superRefine((m, ctx) => {
		const kinds = new Set<string>();
		const names = new Set<string>();
		m.artifacts.forEach((a, index) => {
			if (kinds.has(a.kind) || names.has(a.name)) {
				ctx.addIssue({
					code: "custom",
					path: ["artifacts", index],
					message: "each artifact kind and name may appear once",
				});
			}
			kinds.add(a.kind);
			names.add(a.name);
			if (a.size > RELEASE_ARTIFACT_MAX_BYTES[a.kind]) {
				ctx.addIssue({
					code: "custom",
					path: ["artifacts", index, "size"],
					message: `a ${a.kind} artifact may not exceed ${RELEASE_ARTIFACT_MAX_BYTES[a.kind]} bytes`,
				});
			}
		});
	});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export function artifactOf(
	manifest: Pick<ReleaseManifest, "artifacts">,
	kind: ReleaseArtifactKind,
): ReleaseArtifact | null {
	return manifest.artifacts.find((a) => a.kind === kind) ?? null;
}

export type ReleaseState = "up-to-date" | "available" | "required" | "blocked";

export type ReleaseAssessment = {
	state: ReleaseState;
	/** Why an update is blocked, or a short remark for an older manifest. */
	reason: string | null;
};

/**
 * What a verified manifest means for an installation at `installed`. A manifest that is not newer is "up-to-date"
 * (an older one is never offered: that is the anti-rollback rule for the automatic paths). "blocked" means the jump
 * is not allowed directly (installed version below `minimumFromVersion`, or no control artifact).
 */
export function assessRelease(manifest: ReleaseManifest, installed: string): ReleaseAssessment {
	const order = compareVersions(manifest.version, installed);
	if (order <= 0) {
		return {
			state: "up-to-date",
			reason: order < 0 ? "The published release is older than the installed version." : null,
		};
	}
	if (!artifactOf(manifest, "control")) {
		return { state: "blocked", reason: "This release has no control plane package." };
	}
	if (compareVersions(installed, manifest.minimumFromVersion) < 0) {
		return {
			state: "blocked",
			reason: `Upgrade to ${manifest.minimumFromVersion} or newer first; ${manifest.version} cannot be installed directly over ${installed}.`,
		};
	}
	return { state: manifest.critical ? "required" : "available", reason: null };
}

/** The agent fleet may only move to a release the control plane has already reached. */
export function agentTargetFor(
	manifest: ReleaseManifest,
	controlVersion: string,
): { artifact: ReleaseArtifact; version: string } | null {
	const artifact = artifactOf(manifest, "agent");
	if (!artifact || compareVersions(manifest.version, controlVersion) > 0) return null;
	return { artifact, version: manifest.version };
}

export type UpgradePathCheck =
	| { ok: true }
	| { ok: false; reason: "downgrade" | "same" | "too_old" };

/**
 * Anti-rollback for installing `candidate` over `installed`. Only the host operator may pass `allowDowngrade`;
 * nothing reachable from the API can. The same version is "same" (nothing to do), lower is "downgrade".
 */
export function checkUpgradePath(
	candidate: string,
	installed: string,
	minimumFromVersion: string,
	allowDowngrade = false,
): UpgradePathCheck {
	const order = compareVersions(candidate, installed);
	if (order < 0 && !allowDowngrade) return { ok: false, reason: "downgrade" };
	if (order === 0) return { ok: false, reason: "same" };
	if (order > 0 && compareVersions(installed, minimumFromVersion) < 0) {
		return { ok: false, reason: "too_old" };
	}
	return { ok: true };
}
