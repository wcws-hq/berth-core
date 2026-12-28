import type { Keyring } from "@wcws/crypto";
import { type Database, registry, secret } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	imageRegistryHost,
	isLocalImage,
	type RegistryAuth,
	registryMatchesImage,
	type ServiceSpec,
} from "@wcws/shared";
import { and, eq, inArray } from "drizzle-orm";
import { resolveRegistryAuth } from "../registry/service";

const log = getLogger("deploy.credentials");

/**
 * Plaintext values of environment secrets by name. They live only in the memory of the running deployment and in
 * the signed command to the node. A missing name is an error, never skipped.
 */
export async function resolveSecretValues(
	db: Database,
	keyring: Keyring,
	organizationId: string,
	environmentId: string,
	names: readonly string[],
): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const unique = [...new Set(names)];
	if (unique.length === 0) return out;
	const rows = await db
		.select()
		.from(secret)
		.where(
			and(
				eq(secret.organizationId, organizationId),
				eq(secret.environmentId, environmentId),
				inArray(secret.name, unique),
			),
		);
	const byName = new Map(rows.map((r) => [r.name, r]));
	for (const name of unique) {
		const row = byName.get(name);
		if (!row) {
			throw new AppError("POLICY_VIOLATION", `Secret ${name} does not exist in this environment.`);
		}
		try {
			out.set(name, keyring.decrypt(row.value, `secret.value:${row.id}`));
		} catch (err) {
			log.error({ err, secretId: row.id }, "secret decryption failed");
			throw new AppError("INTERNAL", `Secret ${name} could not be decrypted.`);
		}
	}
	return out;
}

/** Plaintext values for `spec.secretEnv`, keyed by the environment variable name. */
export async function resolveSecrets(
	db: Database,
	keyring: Keyring,
	organizationId: string,
	environmentId: string,
	spec: ServiceSpec,
): Promise<Record<string, string>> {
	const values = await resolveSecretValues(
		db,
		keyring,
		organizationId,
		environmentId,
		spec.secretEnv.map((s) => s.secretName),
	);
	const out: Record<string, string> = {};
	for (const ref of spec.secretEnv) out[ref.name] = values.get(ref.secretName) ?? "";
	return out;
}

/**
 * Plaintext values for `source.build.argSecrets`, keyed by the build argument name. Resolved from the same environment
 * secrets as `secretEnv`, for one build only: they go to the node in the signed build command and nowhere else.
 */
export async function resolveBuildArgSecrets(
	db: Database,
	keyring: Keyring,
	organizationId: string,
	environmentId: string,
	spec: ServiceSpec,
): Promise<Record<string, string>> {
	if (spec.source.type === "image" || spec.source.build.type !== "dockerfile") return {};
	const argSecrets = spec.source.build.argSecrets ?? [];
	const values = await resolveSecretValues(
		db,
		keyring,
		organizationId,
		environmentId,
		argSecrets.map((s) => s.secretName),
	);
	const out: Record<string, string> = {};
	for (const ref of argSecrets) out[ref.name] = values.get(ref.secretName) ?? "";
	return out;
}

/** Registry row of the organization for a registry host, if one is configured. */
async function registryIdForHost(
	db: Database,
	organizationId: string,
	host: string,
): Promise<string | null> {
	const row = (
		await db
			.select({ id: registry.id })
			.from(registry)
			.where(and(eq(registry.organizationId, organizationId), eq(registry.host, host)))
			.limit(1)
	)[0];
	return row?.id ?? null;
}

/** Credentials for a registry host (builds push to it, nodes pull from it); none means anonymous. */
export async function registryAuthForHost(
	db: Database,
	keyring: Keyring,
	organizationId: string,
	host: string,
): Promise<RegistryAuth | undefined> {
	const id = await registryIdForHost(db, organizationId, host);
	return id ? resolveRegistryAuth(db, keyring, id, organizationId) : undefined;
}

/**
 * Credentials a node needs to pull `image`: the registry the service names, otherwise the one saved for the image's host,
 * otherwise none (anonymous). An image built on a node is never pulled, so none is looked up for it. Credentials that
 * belong to another registry than the image are refused, so a password is never sent to the wrong server.
 */
export async function resolveImagePullAuth(
	db: Database,
	keyring: Keyring,
	organizationId: string,
	registryId: string | undefined,
	image: string,
): Promise<RegistryAuth | undefined> {
	if (isLocalImage(image)) return undefined;
	const auth = registryId
		? await resolveRegistryAuth(db, keyring, registryId, organizationId)
		: await registryAuthForHost(db, keyring, organizationId, imageRegistryHost(image));
	if (auth && !registryMatchesImage(auth.server, image)) {
		throw new AppError(
			"POLICY_VIOLATION",
			`The image ${image} is not on the registry ${auth.server}, so its credentials are not sent.`,
		);
	}
	return auth;
}
