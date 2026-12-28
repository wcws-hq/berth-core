import { X509Certificate } from "node:crypto";
import {
	certSha256Fingerprint,
	createCertificateAuthority,
	createServerCertificate,
	generateSigningKeyPair,
	type Keyring,
} from "@wcws/crypto";
import {
	type Database,
	ENVELOPE_COLUMNS,
	instanceSecret,
	instanceSetting,
	toEnvelope,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

const log = getLogger("gateway.pki");

/** Public material lives in `instance_setting` (readable by the CLI without the keyring), private keys in `instance_secret`. */
const PKI_SETTING = {
	caCert: "pki.ca_cert",
	signingPublicKey: "pki.signing_public_key",
	gatewayCert: "pki.gateway_cert",
} as const;
const PKI_SECRET = {
	caKey: "pki.ca_key",
	signingKey: "pki.signing_key",
	gatewayKey: "pki.gateway_key",
} as const;

const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

const GatewayCertSetting = z.object({
	certPem: z.string(),
	hosts: z.array(z.string()),
	notAfter: z.string(),
});

export type Pki = {
	caCertPem: string;
	caKeyPem: string;
	/** Pinned by agents through the join token. */
	caSha256: string;
	signingPublicKeyPem: string;
	signingPrivateKeyPem: string;
	/** Leaf certificate and its private key for the gateway TLS listener. */
	server: { certPem: string; keyPem: string; notAfter: Date };
};

function aad(name: string): string {
	const col = ENVELOPE_COLUMNS.find((c) => c.tableName === "instance_secret");
	if (!col) throw new Error("instance_secret is missing from ENVELOPE_COLUMNS");
	return col.aad(name);
}

type Reader = Pick<Database, "select" | "insert">;

async function readSetting(db: Reader, key: string): Promise<unknown> {
	const row = (
		await db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(and(isNull(instanceSetting.organizationId), eq(instanceSetting.key, key)))
			.limit(1)
	)[0];
	return row?.value;
}

async function writeSetting(db: Reader, key: string, value: unknown): Promise<void> {
	await db
		.insert(instanceSetting)
		.values({ organizationId: null, key, value })
		.onConflictDoUpdate({
			target: [instanceSetting.key],
			targetWhere: sql`organization_id is null`,
			set: { value, updatedAt: new Date() },
		});
}

async function readSecret(db: Reader, keyring: Keyring, name: string): Promise<string | null> {
	const row = (
		await db
			.select({ value: instanceSecret.value })
			.from(instanceSecret)
			.where(eq(instanceSecret.name, name))
			.limit(1)
	)[0];
	return row ? keyring.decrypt(row.value, aad(name)) : null;
}

async function writeSecret(
	db: Reader,
	keyring: Keyring,
	name: string,
	value: string,
): Promise<void> {
	const envelope = toEnvelope(keyring.encrypt(value, aad(name)));
	await db
		.insert(instanceSecret)
		.values({ name, value: envelope })
		.onConflictDoUpdate({
			target: instanceSecret.name,
			set: { value: envelope, updatedAt: new Date() },
		});
}

/** The CA certificate, or null before the first boot has created it. Public information. */
export async function readCaCert(db: Reader): Promise<string | null> {
	const value = await readSetting(db, PKI_SETTING.caCert);
	return typeof value === "string" ? value : null;
}

function sameHosts(a: readonly string[], b: readonly string[]): boolean {
	const left = [...a].sort();
	const right = [...b].sort();
	return left.length === right.length && left.every((h, i) => h === right[i]);
}

/**
 * Create (first boot) or load the instance PKI: the CA, the Ed25519 command-signing key pair and
 * the gateway server certificate for `hosts`. The server certificate is re-issued when it is within
 * 30 days of expiry or the host list changed. Serialised by an advisory lock so concurrent starts
 * (or a CLI and the API) cannot create two CAs.
 */
export async function ensurePki(
	db: Database,
	keyring: Keyring,
	hosts: readonly string[],
	now: Date = new Date(),
): Promise<Pki> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext('wcws.pki'))`);

		let caCertPem = await readCaCert(tx);
		let caKeyPem = await readSecret(tx, keyring, PKI_SECRET.caKey);
		if (!caCertPem || !caKeyPem) {
			if (caCertPem || caKeyPem) {
				throw new Error(
					"instance CA is half present (certificate or key missing); refusing to replace it",
				);
			}
			const ca = await createCertificateAuthority({ commonName: "WCWS Control CA" });
			caCertPem = ca.certPem;
			caKeyPem = ca.privateKeyPem;
			await writeSecret(tx, keyring, PKI_SECRET.caKey, caKeyPem);
			await writeSetting(tx, PKI_SETTING.caCert, caCertPem);
			log.info({ caSha256: certSha256Fingerprint(caCertPem) }, "created the instance CA");
		}

		const storedPublic = await readSetting(tx, PKI_SETTING.signingPublicKey);
		let signingPublic = typeof storedPublic === "string" ? storedPublic : null;
		let signingPrivate = await readSecret(tx, keyring, PKI_SECRET.signingKey);
		if (!signingPublic || !signingPrivate) {
			if (signingPublic || signingPrivate) {
				throw new Error("command signing key is half present; refusing to replace it");
			}
			const pair = generateSigningKeyPair();
			signingPublic = pair.publicKeyPem;
			signingPrivate = pair.privateKeyPem;
			await writeSecret(tx, keyring, PKI_SECRET.signingKey, signingPrivate);
			await writeSetting(tx, PKI_SETTING.signingPublicKey, signingPublic);
			log.info("created the command signing key");
		}

		const stored = GatewayCertSetting.safeParse(await readSetting(tx, PKI_SETTING.gatewayCert));
		let serverKeyPem = await readSecret(tx, keyring, PKI_SECRET.gatewayKey);
		let server: { certPem: string; notAfter: Date } | null = null;
		if (stored.success && serverKeyPem) {
			const notAfter = new Date(stored.data.notAfter);
			if (
				sameHosts(stored.data.hosts, hosts) &&
				notAfter.getTime() - now.getTime() > RENEW_BEFORE_MS
			) {
				server = { certPem: stored.data.certPem, notAfter };
			}
		}
		if (!server || !serverKeyPem) {
			const issued = await createServerCertificate({
				caCertPem,
				caKeyPem,
				hosts: [...hosts],
			});
			serverKeyPem = issued.privateKeyPem;
			server = {
				certPem: issued.certPem,
				notAfter: new Date(new X509Certificate(issued.certPem).validTo),
			};
			await writeSecret(tx, keyring, PKI_SECRET.gatewayKey, serverKeyPem);
			await writeSetting(tx, PKI_SETTING.gatewayCert, {
				certPem: server.certPem,
				hosts: [...hosts],
				notAfter: server.notAfter.toISOString(),
			});
			log.info(
				{ hosts, notAfter: server.notAfter.toISOString() },
				"issued the gateway certificate",
			);
		}

		return {
			caCertPem,
			caKeyPem,
			caSha256: certSha256Fingerprint(caCertPem),
			signingPublicKeyPem: signingPublic,
			signingPrivateKeyPem: signingPrivate,
			server: { certPem: server.certPem, keyPem: serverKeyPem, notAfter: server.notAfter },
		};
	});
}
