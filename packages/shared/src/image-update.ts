import { z } from "zod";

/** A content digest as registries and the engine write it. */
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const DigestSchema = z.string().regex(DIGEST_RE);

const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;
const REPOSITORY_PART_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DOCKER_HUB = "docker.io";

/** What a node answers to `image.check`. It never pulls: the registry is asked for the digest of the tag only. */
export const ImageCheckResultSchema = z.object({
	/** Digests the node knows for the image the service runs (the image's RepoDigests). Empty when it has none. */
	localDigests: z.array(DigestSchema).max(32),
	/** The digest the registry serves for the tag right now. */
	remoteDigest: DigestSchema,
	/** The `org.opencontainers.image.source` label of the local image, if it has one. */
	sourceLabel: z.string().max(512).nullable(),
});
export type ImageCheckResult = z.infer<typeof ImageCheckResultSchema>;

export type ImageReference = {
	/** `docker.io` when the reference names no registry. */
	registry: string;
	/** Path inside the registry. Docker Hub names without an owner get `library/`. */
	repository: string;
	tag: string | null;
	digest: string | null;
};

/**
 * Splits an image reference into registry, repository, tag and digest, or null when it is not a well formed one.
 * The strictness is the point: the parts end up in a registry URL.
 */
export function splitImageReference(image: string): ImageReference | null {
	let rest = image;
	let digest: string | null = null;
	const at = rest.indexOf("@");
	if (at >= 0) {
		digest = rest.slice(at + 1);
		rest = rest.slice(0, at);
		if (!DIGEST_RE.test(digest)) return null;
	}
	const segments = rest.split("/");
	const first = segments[0] ?? "";
	let registry = DOCKER_HUB;
	if (
		segments.length > 1 &&
		(first.includes(".") || first.includes(":") || first === "localhost")
	) {
		registry = first.toLowerCase();
		segments.shift();
	}
	const last = segments.pop() ?? "";
	const colon = last.lastIndexOf(":");
	const tag = colon >= 0 ? last.slice(colon + 1) : null;
	segments.push(colon >= 0 ? last.slice(0, colon) : last);
	if (!HOST_RE.test(registry)) return null;
	if (segments.length === 0 || !segments.every((s) => REPOSITORY_PART_RE.test(s))) return null;
	if (tag !== null && !TAG_RE.test(tag)) return null;
	if (registry === DOCKER_HUB && segments.length === 1) segments.unshift("library");
	return { registry, repository: segments.join("/"), tag, digest };
}

export type TagKind = "moving" | "pinned";

/**
 * Whether a tag names one exact release. A tag with three numeric parts (`1.27.3`) does; `latest`, a bare major
 * (`17`) or a name (`stable`) follow new releases. Two parts (`8.4`) follow releases too, except for Postgres,
 * whose `17.12` is a single release. A digest reference never changes. Even a pinned tag can be rebuilt by its
 * publisher, which is why the digest is compared in every case.
 */
export function tagKind(image: string): TagKind {
	const ref = splitImageReference(image);
	if (!ref) return "moving";
	if (ref.digest) return "pinned";
	if (!ref.tag) return "moving";
	const match = /^v?(\d+(?:\.\d+)*)(?:[-_+].*)?$/.exec(ref.tag);
	if (!match?.[1]) return "moving";
	const parts = match[1].split(".");
	if (parts.length >= 3) return "pinned";
	const isPostgres = ref.repository.split("/").pop() === "postgres";
	return parts.length === 2 && isPostgres && Number(parts[0]) >= 10 ? "pinned" : "moving";
}

export type DigestVerdict = "current" | "available" | "unknown";

/**
 * The node's digests against the registry's. The node holds the digest of the manifest list for a multi-platform tag,
 * the same one the registry serves for the tag, so a match means "this is the image the tag points at". No digest on
 * the node (an image it did not pull from a registry) cannot be compared.
 */
export function compareImageDigests(local: readonly string[], remote: string): DigestVerdict {
	if (local.length === 0) return "unknown";
	return local.includes(remote) ? "current" : "available";
}

const GITHUB_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/;

/**
 * The releases page of the repository an image says it was built from, for images on ghcr.io or Docker Hub whose
 * `org.opencontainers.image.source` label points at GitHub. Nothing is fetched: this only builds a link.
 */
export function releaseNotesUrl(image: string, sourceLabel: string | null): string | null {
	if (!sourceLabel) return null;
	const ref = splitImageReference(image);
	if (!ref || (ref.registry !== "ghcr.io" && ref.registry !== DOCKER_HUB)) return null;
	let url: URL;
	try {
		url = new URL(sourceLabel);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.port) {
		return null;
	}
	const match = GITHUB_PATH_RE.exec(url.pathname);
	return match ? `https://github.com/${match[1]}/${match[2]}/releases` : null;
}

export const IMAGE_UPDATE_STATES = [
	"unchecked",
	"current",
	"available",
	"unknown",
	"failed",
	"too_old",
	"unsupported",
] as const;
export type ImageUpdateState = (typeof IMAGE_UPDATE_STATES)[number];

/**
 * What the screens show for a service that runs a prebuilt image. `too_old` means the server's agent cannot check
 * yet; `unsupported` means this service cannot be checked at all (a digest-pinned image, a Kubernetes server).
 * `message` explains `unknown`, `failed` and `unsupported`.
 */
export const ImageUpdateViewSchema = z.object({
	state: z.enum(IMAGE_UPDATE_STATES),
	image: z.string(),
	tag: z.enum(["moving", "pinned"]),
	checkedAt: z.iso.datetime().nullable(),
	message: z.string().nullable(),
	releaseNotesUrl: z.string().nullable(),
});
export type ImageUpdateView = z.infer<typeof ImageUpdateViewSchema>;
