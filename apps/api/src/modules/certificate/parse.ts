import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { AppError } from "@wcws/shared";

/** Smallest accepted key sizes. RSA below 2048 bits and EC below P-256 are not acceptable for a public site. */
const MIN_RSA_BITS = 2048;
const EC_CURVE_BITS: Readonly<Record<string, number>> = {
	prime256v1: 256,
	secp384r1: 384,
	secp521r1: 521,
};
const MAX_CHAIN_LENGTH = 5;
/** Days before expiry at which `certificate.expiring` is announced, largest first. 0 means it has expired. */
export const EXPIRY_WINDOWS_DAYS = [30, 14, 7, 3, 1, 0] as const;
const EXPIRING_SOON_DAYS = 30;
const DAY_MS = 86_400_000;

const BLOCK_RE = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;

export type ParsedCertificate = {
	/** The chain re-serialized as clean PEM, leaf first. */
	chainPem: string;
	commonName: string | null;
	/** DNS names and IP addresses from the subject alternative names, lowercase. */
	subjects: string[];
	issuer: string;
	serialNumber: string;
	fingerprint: string;
	keyType: "rsa" | "ec";
	keyBits: number;
	chainLength: number;
	notBefore: Date;
	notAfter: Date;
};

const bad = (message: string): AppError => new AppError("BAD_REQUEST", message);

function field(dn: string, name: string): string | null {
	const m = new RegExp(`^${name}=(.+)$`, "m").exec(dn);
	return m?.[1]?.trim() ?? null;
}

function parseSubjects(san: string | undefined): string[] {
	if (!san) return [];
	const out: string[] = [];
	for (const entry of san.split(/,\s*(?=DNS:|IP Address:|URI:|email:|othername:)/)) {
		const dns = /^DNS:(.+)$/.exec(entry);
		const ip = /^IP Address:(.+)$/.exec(entry);
		const value = (dns?.[1] ?? ip?.[1])?.trim().replace(/^"(.*)"$/, "$1");
		if (value) out.push(value.toLowerCase());
	}
	return [...new Set(out)];
}

/** Whether the certificate is valid for `host`: SAN DNS names when present (else the common name), one wildcard label. */
export function certificateCoversHost(
	cert: { commonName: string | null; subjects: readonly string[] },
	host: string,
): boolean {
	const wanted = host.toLowerCase();
	const names =
		cert.subjects.length > 0
			? cert.subjects
			: cert.commonName
				? [cert.commonName.toLowerCase()]
				: [];
	return names.some((name) => {
		if (name === wanted) return true;
		if (!name.startsWith("*.")) return false;
		const rest = name.slice(1);
		const dot = wanted.indexOf(".");
		return dot > 0 && wanted.slice(dot) === rest && !wanted.slice(0, dot).includes(".");
	});
}

export type CertificateStatus = "valid" | "expiring" | "expired";

export function certificateStatus(
	notAfter: Date,
	now: Date,
): { status: CertificateStatus; daysLeft: number } {
	const daysLeft = Math.floor((notAfter.getTime() - now.getTime()) / DAY_MS);
	if (notAfter.getTime() <= now.getTime()) return { status: "expired", daysLeft };
	return { status: daysLeft <= EXPIRING_SOON_DAYS ? "expiring" : "valid", daysLeft };
}

/** The window (days left) that should be announced next, or null when nothing new is due. */
export function dueExpiryWindow(daysLeft: number, announced: number | null): number | null {
	const due = EXPIRY_WINDOWS_DAYS.filter(
		(w) => daysLeft <= w && (announced === null || w < announced),
	);
	return due.length === 0 ? null : Math.min(...due);
}

function parseChain(chainPem: string): X509Certificate[] {
	const blocks = chainPem.match(BLOCK_RE) ?? [];
	if (blocks.length === 0) throw bad("The certificate is not a PEM certificate chain.");
	if (blocks.length > MAX_CHAIN_LENGTH)
		throw bad(`The chain has more than ${MAX_CHAIN_LENGTH} certificates.`);
	const certs = blocks.map((block, i) => {
		try {
			return new X509Certificate(block);
		} catch {
			throw bad(`Certificate ${i + 1} of the chain cannot be parsed.`);
		}
	});
	for (let i = 0; i + 1 < certs.length; i++) {
		const current = certs[i];
		const next = certs[i + 1];
		if (current && next && !current.checkIssued(next)) {
			throw bad(
				`Certificate ${i + 1} was not issued by certificate ${i + 2}. Put the leaf first, then its issuers in order.`,
			);
		}
	}
	return certs;
}

/**
 * Validates an uploaded certificate chain and private key and extracts the metadata that is shown and stored.
 * Rejects: unparsable or mis-ordered chains, encrypted or unsupported keys, weak keys, a key that does not
 * belong to the leaf, and a leaf that has already expired.
 */
export function parseCertificateBundle(
	chainPem: string,
	privateKeyPem: string,
	now: Date,
): ParsedCertificate {
	const chain = parseChain(chainPem);
	const leaf = chain[0];
	if (!leaf) throw bad("The certificate is not a PEM certificate chain.");

	let key: ReturnType<typeof createPrivateKey>;
	try {
		key = createPrivateKey({ key: privateKeyPem, format: "pem" });
	} catch {
		throw bad("The private key cannot be read. It must be an unencrypted PEM key.");
	}
	let keyType: "rsa" | "ec";
	let keyBits: number;
	const details = key.asymmetricKeyDetails;
	if (key.asymmetricKeyType === "rsa") {
		keyType = "rsa";
		keyBits = details?.modulusLength ?? 0;
		if (keyBits < MIN_RSA_BITS)
			throw bad(`RSA keys must be at least ${MIN_RSA_BITS} bits (this one is ${keyBits}).`);
	} else if (key.asymmetricKeyType === "ec") {
		keyType = "ec";
		keyBits = EC_CURVE_BITS[details?.namedCurve ?? ""] ?? 0;
		if (keyBits === 0) throw bad("Elliptic curve keys must use P-256, P-384 or P-521.");
	} else {
		throw bad("Only RSA and elliptic curve (P-256, P-384, P-521) keys are supported.");
	}
	if (!leaf.checkPrivateKey(key)) throw bad("The private key does not match the certificate.");

	const notBefore = new Date(leaf.validFrom);
	const notAfter = new Date(leaf.validTo);
	if (Number.isNaN(notBefore.getTime()) || Number.isNaN(notAfter.getTime())) {
		throw bad("The certificate has no readable validity period.");
	}
	if (notAfter.getTime() <= now.getTime())
		throw bad(`The certificate expired on ${notAfter.toISOString()}.`);

	return {
		chainPem: `${chain.map((c) => c.toString().trim()).join("\n")}\n`,
		commonName: field(leaf.subject, "CN"),
		subjects: parseSubjects(leaf.subjectAltName),
		issuer:
			field(leaf.issuer, "CN") ?? field(leaf.issuer, "O") ?? leaf.issuer.replace(/\n+/g, ", "),
		serialNumber: leaf.serialNumber.toLowerCase(),
		fingerprint: createHash("sha256").update(leaf.raw).digest("hex"),
		keyType,
		keyBits,
		chainLength: chain.length,
		notBefore,
		notAfter,
	};
}
