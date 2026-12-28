import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
	AppError,
	isAddressAllowed,
	normalizeRegistryHost,
	type RegistryAuth,
	splitImageReference,
} from "@wcws/shared";

/** One request, one answer; a slow registry never holds a node for longer than this. */
const REQUEST_TIMEOUT_MS = 15_000;
/** A manifest is small. Anything bigger is not one, and the digest of a truncated body would be wrong. */
const MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const TOKEN_MAX_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Every manifest type a tag can point at, so the registry answers with the digest of what the tag is, list or not. */
const MANIFEST_ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export type RegistryRequest = {
	url: URL;
	method: "GET" | "HEAD";
	headers: Record<string, string>;
	maxBytes: number;
	signal: AbortSignal;
};
export type RegistryResponse = {
	status: number;
	/** Header names in lower case. */
	headers: Record<string, string>;
	body: Buffer;
};
/** One HTTP request without following redirects. The unit test replaces it, so no check test needs a socket. */
export type RegistryTransport = (req: RegistryRequest) => Promise<RegistryResponse>;

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
	if (!res.body) return Buffer.alloc(0);
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
		size += chunk.byteLength;
		if (size > maxBytes) {
			throw new AppError("RUNTIME_ERROR", "The registry sent a larger answer than expected.");
		}
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

/**
 * The real network: resolves the host first and refuses cloud metadata addresses. Private and loopback addresses stay
 * reachable because a private registry on the node's own network is a normal setup; the node's engine pulls from it too.
 */
export const systemRegistryTransport: RegistryTransport = async (req) => {
	const host = req.url.hostname.replace(/^\[|\]$/g, "");
	const addresses = await lookup(host, { all: true });
	if (addresses.length === 0 || !addresses.every((a) => isAddressAllowed(a.address, true))) {
		throw new AppError("POLICY_VIOLATION", "The registry address is not allowed from this node.");
	}
	const res = await fetch(req.url, {
		method: req.method,
		headers: req.headers,
		redirect: "manual",
		signal: AbortSignal.any([req.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
	});
	const headers: Record<string, string> = {};
	res.headers.forEach((value, name) => {
		headers[name.toLowerCase()] = value;
	});
	return {
		status: res.status,
		headers,
		body: req.method === "HEAD" ? Buffer.alloc(0) : await readCapped(res, req.maxBytes),
	};
};

type Fetcher = {
	transport: RegistryTransport;
	signal: AbortSignal;
};

/** Follows redirects (a registry may hand a manifest to a CDN) over https only, never forwarding credentials to another host. */
async function send(
	f: Fetcher,
	url: URL,
	method: "GET" | "HEAD",
	headers: Record<string, string>,
	maxBytes: number,
): Promise<RegistryResponse> {
	let current = url;
	let currentHeaders = headers;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		if (current.protocol !== "https:") {
			throw new AppError("POLICY_VIOLATION", "Registry requests must use https.");
		}
		const res = await f.transport({
			url: current,
			method,
			headers: currentHeaders,
			maxBytes,
			signal: f.signal,
		});
		if (!REDIRECT_STATUSES.has(res.status)) return res;
		const location = res.headers.location;
		if (!location) {
			throw new AppError("RUNTIME_ERROR", "The registry sent a redirect without a target.");
		}
		let next: URL;
		try {
			next = new URL(location, current);
		} catch {
			throw new AppError("RUNTIME_ERROR", "The registry sent a redirect to an invalid address.");
		}
		if (next.host !== current.host) {
			currentHeaders = Object.fromEntries(
				Object.entries(currentHeaders).filter(([name]) => name !== "authorization"),
			);
		}
		current = next;
	}
	throw new AppError("RUNTIME_ERROR", "The registry redirected too many times.");
}

type Challenge = { scheme: "basic" | "bearer"; params: Record<string, string> };

function parseChallenge(header: string | undefined): Challenge | null {
	const scheme = /^\s*(basic|bearer)\b/i.exec(header ?? "")?.[1]?.toLowerCase();
	if (!header || (scheme !== "basic" && scheme !== "bearer")) return null;
	const params: Record<string, string> = {};
	for (const m of header.matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) {
		if (m[1] && m[2] !== undefined) params[m[1].toLowerCase()] = m[2];
	}
	return { scheme, params };
}

const basicHeader = (auth: RegistryAuth): string =>
	`Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;

/**
 * Whether credentials for the registry may go to its token service. Docker Hub (`registry-1.docker.io` and
 * `auth.docker.io`) and GitLab (`registry.gitlab.com` and `gitlab.com`) keep the two on different hosts, so hosts of
 * the same two-label domain count. The token service is named by the remote side, so any other host gets none.
 * Addresses must match exactly.
 */
function sharesDomain(registryHost: string, realmHost: string): boolean {
	if (registryHost === realmHost) return true;
	if (isIP(registryHost) !== 0 || isIP(realmHost) !== 0) return false;
	const apex = (host: string): string => host.split(".").slice(-2).join(".");
	return apex(registryHost) === apex(realmHost);
}

async function bearerToken(
	f: Fetcher,
	challenge: Challenge,
	registryHost: string,
	repository: string,
	auth: RegistryAuth | undefined,
): Promise<string> {
	let realm: URL;
	try {
		realm = new URL(challenge.params.realm ?? "");
	} catch {
		throw new AppError("RUNTIME_ERROR", "The registry sent an invalid authentication challenge.");
	}
	if (challenge.params.service) realm.searchParams.set("service", challenge.params.service);
	realm.searchParams.set("scope", challenge.params.scope ?? `repository:${repository}:pull`);
	const headers: Record<string, string> =
		auth && sharesDomain(registryHost, realm.hostname) ? { authorization: basicHeader(auth) } : {};
	const res = await send(f, realm, "GET", headers, TOKEN_MAX_BYTES);
	if (res.status !== 200) {
		throw new AppError(
			"RUNTIME_ERROR",
			auth
				? "The registry's token service did not accept the saved credentials."
				: "The registry's token service refused an anonymous request. Add the registry under Registries so the node can sign in.",
		);
	}
	let token: unknown;
	try {
		const body = JSON.parse(res.body.toString("utf8")) as {
			token?: unknown;
			access_token?: unknown;
		};
		token = body.token ?? body.access_token;
	} catch {
		throw new AppError("RUNTIME_ERROR", "The registry's token service sent an unreadable answer.");
	}
	if (typeof token !== "string" || token.length === 0) {
		throw new AppError("RUNTIME_ERROR", "The registry's token service sent no token.");
	}
	return `Bearer ${token}`;
}

function statusError(status: number, hasCredentials: boolean): AppError {
	switch (status) {
		case 401:
		case 403:
			return new AppError(
				"RUNTIME_ERROR",
				hasCredentials
					? "The registry did not accept the saved credentials for this image."
					: "The registry needs credentials for this image. Add the registry under Registries.",
			);
		case 404:
			return new AppError("NOT_FOUND", "The registry has no image with this tag.");
		case 429:
			return new AppError("RATE_LIMITED", "The registry is limiting requests. Try again later.");
		default:
			return new AppError("RUNTIME_ERROR", `The registry answered HTTP ${status}.`);
	}
}

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

/**
 * The digest a registry serves for an image's tag right now, asked with a manifest HEAD (registry v2 API); nothing is
 * pulled. An anonymous request that gets a challenge goes through the token handshake, with `auth` when the image
 * is private. A registry that does not send `Docker-Content-Digest` is asked for the manifest itself, and the
 * digest is computed over its exact bytes.
 */
export async function fetchRegistryDigest(
	image: string,
	opts: { auth?: RegistryAuth; transport: RegistryTransport; signal: AbortSignal },
): Promise<string> {
	const ref = splitImageReference(image);
	if (!ref) throw new AppError("BAD_REQUEST", "The image reference is not valid.");
	if (ref.digest) {
		throw new AppError(
			"BAD_REQUEST",
			"An image pinned to a digest never changes, so there is nothing to check.",
		);
	}
	const registry = normalizeRegistryHost(ref.registry);
	const host = registry === "docker.io" ? "registry-1.docker.io" : registry;
	const url = new URL(`https://${host}/v2/${ref.repository}/manifests/${ref.tag ?? "latest"}`);
	const f: Fetcher = { transport: opts.transport, signal: opts.signal };

	let authorization: string | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		const headers = { accept: MANIFEST_ACCEPT, ...(authorization ? { authorization } : {}) };
		const head = await send(f, url, "HEAD", headers, 0);
		if (head.status === 200) {
			const served = head.headers["docker-content-digest"];
			if (served !== undefined) {
				if (!DIGEST_RE.test(served)) {
					throw new AppError("RUNTIME_ERROR", "The registry sent a digest this node cannot read.");
				}
				return served;
			}
			const manifest = await send(f, url, "GET", headers, MANIFEST_MAX_BYTES);
			if (manifest.status !== 200) throw statusError(manifest.status, opts.auth !== undefined);
			return `sha256:${createHash("sha256").update(manifest.body).digest("hex")}`;
		}
		if (head.status !== 401 || attempt > 0) throw statusError(head.status, opts.auth !== undefined);
		const challenge = parseChallenge(head.headers["www-authenticate"]);
		if (challenge?.scheme === "bearer") {
			authorization = await bearerToken(f, challenge, url.hostname, ref.repository, opts.auth);
		} else if (challenge?.scheme === "basic" && opts.auth) {
			authorization = basicHeader(opts.auth);
		} else {
			throw statusError(401, opts.auth !== undefined);
		}
	}
	throw statusError(401, opts.auth !== undefined);
}
