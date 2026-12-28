import type { Keyring } from "@wcws/crypto";
import { type DbOrTx, registry, service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError } from "@wcws/shared";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type OutboundFetch, outboundFetch } from "../../safe-fetch";
import { iso } from "../../util";

const log = getLogger("registry");

/** Binds a ciphertext to its row and column; a copied envelope fails to decrypt anywhere else. */
export const registryPasswordAad = (id: string): string => `registry.password:${id}`;

export const RegistryHost = z
	.string()
	.trim()
	.toLowerCase()
	.regex(
		/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/,
		"must be a registry host, optionally with a port (no scheme or path)",
	);

/** Metadata only. The password column is never selected into a response. */
export const toDto = (r: Omit<typeof registry.$inferSelect, "password">) => ({
	id: r.id,
	name: r.name,
	host: r.host,
	username: r.username,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

/** Docker Hub's registry API does not live on the name people type. */
const HOST_ALIASES: Record<string, string> = {
	"docker.io": "registry-1.docker.io",
	"index.docker.io": "registry-1.docker.io",
};

export type RegistryAuth = { server: string; username: string; password: string };

/**
 * Credentials for the deploy engine to hand to a node when pulling or pushing. The row is looked up
 * by organization as well, so a service can never borrow another tenant's registry.
 */
export async function resolveRegistryAuth(
	db: DbOrTx,
	keyring: Keyring,
	registryId: string,
	organizationId: string,
): Promise<RegistryAuth> {
	const row = (
		await db
			.select()
			.from(registry)
			.where(and(eq(registry.id, registryId), eq(registry.organizationId, organizationId)))
			.limit(1)
	)[0];
	if (!row) throw new AppError("NOT_FOUND", "Registry not found");
	try {
		return {
			server: row.host,
			username: row.username,
			password: keyring.decrypt(row.password, registryPasswordAad(row.id)),
		};
	} catch (e) {
		log.error({ err: e, registryId: row.id }, "registry password decryption failed");
		throw new AppError("INTERNAL", "The registry credentials could not be decrypted");
	}
}

/** Names of services in the organization whose spec pulls from this registry. */
export async function servicesUsingRegistry(
	db: DbOrTx,
	organizationId: string,
	registryId: string,
	limit = 5,
): Promise<string[]> {
	const rows = await db
		.select({ name: service.name })
		.from(service)
		.where(
			and(
				eq(service.organizationId, organizationId),
				sql`${service.spec} -> 'source' ->> 'registryId' = ${registryId}`,
			),
		)
		.limit(limit);
	return rows.map((r) => r.name);
}

export type RegistryTestResult = { ok: boolean; status: number | null; message: string };

const basic = (username: string, password: string): string =>
	`Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

/** Parse `Bearer realm="...",service="...",scope="..."`. */
function parseBearerChallenge(
	header: string,
): { realm: string; params: Record<string, string> } | null {
	if (!/^bearer\s/i.test(header)) return null;
	const params: Record<string, string> = {};
	for (const m of header.matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) {
		if (m[1] && m[2] !== undefined) params[m[1].toLowerCase()] = m[2];
	}
	const realm = params.realm;
	return realm ? { realm, params } : null;
}

const headerValue = (v: string | string[] | undefined): string =>
	Array.isArray(v) ? (v[0] ?? "") : (v ?? "");

/**
 * Registry API check (`GET /v2/`). Registries that answer 401 with a Bearer challenge (Docker Hub,
 * GHCR, most hosted ones) get the token handshake with the same Basic credentials; a registry that
 * accepts Basic directly is checked in one request. Loopback registries are tried over plain http
 * after https, and only when the organization allows local registries.
 */
export async function testRegistryCredentials(
	input: { host: string; username: string; password: string },
	opts: { allowLocal: boolean; fetcher?: OutboundFetch },
): Promise<RegistryTestResult> {
	const fetcher = opts.fetcher ?? outboundFetch;
	const host = HOST_ALIASES[input.host] ?? input.host;
	const schemes = opts.allowLocal ? (["https", "http"] as const) : (["https"] as const);
	const auth = basic(input.username, input.password);

	let lastMessage = "The registry could not be reached.";
	for (const scheme of schemes) {
		let url: URL;
		try {
			url = new URL(`${scheme}://${host}/v2/`);
		} catch {
			return { ok: false, status: null, message: "The registry host is not valid." };
		}
		try {
			const first = await fetcher({
				url,
				headers: { authorization: auth },
				allowLoopback: opts.allowLocal,
			});
			return await interpret(first, auth, url, fetcher, opts.allowLocal);
		} catch (e) {
			if (e instanceof AppError && e.code === "BAD_REQUEST") {
				lastMessage = e.message;
				continue;
			}
			throw e;
		}
	}
	return { ok: false, status: null, message: lastMessage };
}

async function interpret(
	res: { status: number; headers: Record<string, string | string[] | undefined> },
	auth: string,
	base: URL,
	fetcher: OutboundFetch,
	allowLocal: boolean,
): Promise<RegistryTestResult> {
	if (res.status === 200) return { ok: true, status: 200, message: "Credentials accepted." };
	if (res.status !== 401) {
		return { ok: false, status: res.status, message: `The registry answered HTTP ${res.status}.` };
	}
	const challenge = parseBearerChallenge(headerValue(res.headers["www-authenticate"]));
	if (!challenge) {
		return { ok: false, status: 401, message: "The registry rejected the credentials." };
	}
	let realm: URL;
	try {
		realm = new URL(challenge.realm);
	} catch {
		return {
			ok: false,
			status: 401,
			message: "The registry sent an invalid authentication challenge.",
		};
	}
	if (challenge.params.service) realm.searchParams.set("service", challenge.params.service);
	// The realm comes from the remote side, so it goes through the same guard as the registry host.
	const token = await fetcher({
		url: realm,
		headers: { authorization: auth },
		allowLoopback: allowLocal,
	});
	if (token.status === 200) {
		log.debug({ host: base.host }, "registry token handshake succeeded");
		return { ok: true, status: 200, message: "Credentials accepted." };
	}
	return { ok: false, status: token.status, message: "The registry rejected the credentials." };
}
