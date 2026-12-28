import { AppError } from "@wcws/shared";

const COMPONENT_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const HOST_RE =
	/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*(?::[0-9]{1,5})?$/;
const DOCKER_HUB = "docker.io";
const HUB_ALIASES = new Set(["index.docker.io", "registry-1.docker.io", "registry.hub.docker.com"]);

export type ImageRef = {
	/** Registry host[:port] exactly as written, or `docker.io` when the reference had none. */
	registry: string;
	/** Reference without tag and digest, as the Engine API expects it (`host/path`). */
	name: string;
	tag?: string;
	digest?: string;
};

function looksLikeHost(segment: string): boolean {
	return segment.includes(".") || segment.includes(":") || segment === "localhost";
}

export function parseImageRef(input: string): ImageRef {
	if (input.length > 255 || input !== input.trim())
		throw new AppError("BAD_REQUEST", "image reference is malformed");
	let rest = input;
	let digest: string | undefined;
	const at = rest.indexOf("@");
	if (at >= 0) {
		digest = rest.slice(at + 1);
		rest = rest.slice(0, at);
		if (!DIGEST_RE.test(digest))
			throw new AppError("BAD_REQUEST", "image digest must be sha256:<64 hex>");
	}
	const segments = rest.split("/");
	let registry = DOCKER_HUB;
	const first = segments[0] ?? "";
	if (segments.length > 1 && looksLikeHost(first)) {
		registry = first;
		segments.shift();
	}
	const last = segments.pop() ?? "";
	const colon = last.lastIndexOf(":");
	const lastName = colon >= 0 ? last.slice(0, colon) : last;
	const tag = colon >= 0 ? last.slice(colon + 1) : undefined;
	segments.push(lastName);
	if (!HOST_RE.test(registry) || segments.some((s) => !COMPONENT_RE.test(s))) {
		throw new AppError("BAD_REQUEST", "image reference is malformed");
	}
	if (tag !== undefined && !TAG_RE.test(tag))
		throw new AppError("BAD_REQUEST", "image tag is malformed");
	const path = segments.join("/");
	const name = registry === DOCKER_HUB && !looksLikeHost(first) ? path : `${registry}/${path}`;
	return { registry, name, tag, digest };
}

/** Canonical registry host: Docker Hub aliases collapse, case is folded. */
export function normalizeRegistryHost(server: string): string {
	const host = server
		.trim()
		.replace(/^https?:\/\//i, "")
		.replace(/\/.*$/, "")
		.toLowerCase();
	return HUB_ALIASES.has(host) ? DOCKER_HUB : host;
}

export function isLocalRegistry(registry: string): boolean {
	const host = registry.split(":")[0] ?? registry;
	return host === "localhost" || host === "127.0.0.1";
}
