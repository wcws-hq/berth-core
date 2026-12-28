import type { Keyring } from "@wcws/crypto";
import type { Database } from "@wcws/db";
import {
	AppError,
	type DeliveredCertificate,
	type DnsResolverRef,
	type HashedBasicAuth,
	type ResolvedConfigMount,
	type ServiceSpec,
} from "@wcws/shared";
import bcrypt from "bcryptjs";
import { loadDeliverableCertificates } from "../certificate/service";
import { loadDnsResolvers } from "../dnsProvider/service";
import { resolveSecretValues } from "./credentials";

/** bcrypt work factor. Traefik verifies it on every request, so it is a trade between guessing cost and latency. */
const BASIC_AUTH_BCRYPT_COST = 10;
/** bcrypt only reads the first 72 bytes; a longer password would be silently truncated. */
const BCRYPT_MAX_BYTES = 72;
const MIN_PASSWORD_LENGTH = 8;

export type RoutingDelivery = {
	basicAuth: HashedBasicAuth | undefined;
	certificates: DeliveredCertificate[];
	configMounts: ResolvedConfigMount[];
	dnsResolvers: DnsResolverRef[];
	/** Every sensitive value above, for the deployment log to scrub. */
	sensitive: string[];
};

function pemSecrets(pem: string): string[] {
	return pem.split(/\r?\n/).filter((l) => l.length >= 16 && !l.startsWith("-----"));
}

/**
 * Turns the secret references of a spec into what a node needs: bcrypt hashes for basic auth (the cleartext
 * password never leaves this function), config files with their contents, and certificates with their keys.
 * Nothing here is persisted; the result goes into the signed apply command only.
 */
export async function resolveRoutingDelivery(
	db: Database,
	keyring: Keyring,
	organizationId: string,
	environmentId: string,
	spec: ServiceSpec,
	now: Date,
): Promise<RoutingDelivery> {
	const sensitive: string[] = [];
	const names = [
		...(spec.basicAuth?.users.map((u) => u.secretName) ?? []),
		...spec.configMounts.flatMap((m) =>
			m.files.flatMap((f) => (f.secret === true ? [f.secretName] : [])),
		),
	];
	const values = await resolveSecretValues(db, keyring, organizationId, environmentId, names);
	const value = (name: string): string => values.get(name) ?? "";

	let basicAuth: HashedBasicAuth | undefined;
	if (spec.basicAuth) {
		const users: HashedBasicAuth["users"] = [];
		for (const u of spec.basicAuth.users) {
			const password = value(u.secretName);
			sensitive.push(password);
			if (Buffer.byteLength(password, "utf8") > BCRYPT_MAX_BYTES) {
				throw new AppError(
					"POLICY_VIOLATION",
					`The password of basic auth user ${u.username} is longer than ${BCRYPT_MAX_BYTES} bytes, which bcrypt would silently truncate.`,
				);
			}
			if (password.length < MIN_PASSWORD_LENGTH) {
				throw new AppError(
					"POLICY_VIOLATION",
					`The password of basic auth user ${u.username} must be at least ${MIN_PASSWORD_LENGTH} characters.`,
				);
			}
			users.push({
				username: u.username,
				hash: await bcrypt.hash(password, BASIC_AUTH_BCRYPT_COST),
			});
		}
		basicAuth = { users };
	}

	const configMounts = spec.configMounts.map((m) => ({
		mountPath: m.mountPath,
		files: m.files.map((f) => {
			if (f.secret === true) {
				const content = value(f.secretName);
				sensitive.push(content, ...content.split(/\r?\n/).filter((l) => l.length >= 16));
				return { name: f.name, content, secret: true };
			}
			return { name: f.name, content: f.content, secret: false };
		}),
	}));

	const certificates = await loadDeliverableCertificates(
		db,
		keyring,
		organizationId,
		spec.domains.flatMap((d) => (d.certificateId ? [d.certificateId] : [])),
		now,
	);
	for (const c of certificates) sensitive.push(...pemSecrets(c.privateKeyPem));

	// Kinds only: the provider credentials travel in `node.prepare`, never in a workload.
	const dnsResolvers = await loadDnsResolvers(db, organizationId, spec);

	return { basicAuth, certificates, configMounts, dnsResolvers, sensitive };
}
