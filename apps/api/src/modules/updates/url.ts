import type { ReleaseChannel } from "@wcws/shared";
import { AppError } from "@wcws/shared";
import { assertSafeUrlSyntax } from "../../safe-fetch";

const MAX_URL_LENGTH = 512;

/**
 * The manifest URL an owner or the environment supplies: https only, a DNS name (no IP literal, no name that means
 * this machine or a private network), no credentials, no query or fragment, and `{channel}` allowed as a placeholder
 * for `stable` or `beta`. Syntax only: the address checks that need DNS run again inside the safe fetch on every request.
 */
export function parseManifestUrlTemplate(raw: string): string {
	const text = raw.trim();
	if (text.length === 0 || text.length > MAX_URL_LENGTH) {
		throw new AppError(
			"BAD_REQUEST",
			`The manifest URL must be 1 to ${MAX_URL_LENGTH} characters.`,
		);
	}
	let url: URL;
	try {
		url = new URL(text.replaceAll("{channel}", "stable"));
	} catch {
		throw new AppError("BAD_REQUEST", "The manifest URL is not a valid URL.");
	}
	assertSafeUrlSyntax(url);
	if (/^[\d.]+$/.test(url.hostname) || url.hostname.includes(":")) {
		throw new AppError("BAD_REQUEST", "The manifest URL must use a host name, not an IP address.");
	}
	if (url.search !== "" || url.hash !== "") {
		throw new AppError("BAD_REQUEST", "The manifest URL must not contain a query or fragment.");
	}
	if (!url.pathname.endsWith(".json")) {
		throw new AppError(
			"BAD_REQUEST",
			"The manifest URL must end in .json (normally release.json).",
		);
	}
	return text;
}

export function resolveManifestUrl(template: string, channel: ReleaseChannel): URL {
	return new URL(template.replaceAll("{channel}", channel));
}

/** Where a sibling file of the manifest lives: the signature (`<url>.sig`) or an artifact next to it. */
export function siblingUrl(manifest: URL, name: string): URL {
	const url = new URL(manifest);
	url.pathname = `${url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1)}${name}`;
	return url;
}

export function signatureUrl(manifest: URL): URL {
	const url = new URL(manifest);
	url.pathname = `${url.pathname}.sig`;
	return url;
}
