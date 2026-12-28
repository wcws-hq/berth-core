import "reflect-metadata";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import * as x509 from "@peculiar/x509";
import { CryptoError } from "./envelope";

x509.cryptoProvider.set(webcrypto as unknown as Crypto);

const KEY_ALG = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN_ALG = { name: "ECDSA", hash: "SHA-256" } as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const SPIFFE_PREFIX = "spiffe://wcws/agent/";

function pem(der: ArrayBuffer, label: string): string {
	const body =
		Buffer.from(der)
			.toString("base64")
			.match(/.{1,64}/g)
			?.join("\n") ?? "";
	return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

async function exportPrivateKey(key: CryptoKey): Promise<string> {
	return pem(await webcrypto.subtle.exportKey("pkcs8", key as webcrypto.CryptoKey), "PRIVATE KEY");
}

async function importPrivateKey(privatePem: string): Promise<CryptoKey> {
	const b64 = privatePem.replace(/-----[A-Z ]+-----|\s/g, "");
	return (await webcrypto.subtle.importKey("pkcs8", Buffer.from(b64, "base64"), KEY_ALG, false, [
		"sign",
	])) as unknown as CryptoKey;
}

type KeyPair = { publicKey: CryptoKey; privateKey: CryptoKey };

async function generateKeys(): Promise<KeyPair> {
	return (await webcrypto.subtle.generateKey(KEY_ALG, true, [
		"sign",
		"verify",
	])) as unknown as KeyPair;
}

function serial(): string {
	return `0${randomBytes(15).toString("hex")}`;
}

export type KeyedCertificate = { certPem: string; privateKeyPem: string };

export async function createCertificateAuthority(opts: {
	commonName: string;
	validityDays?: number;
}): Promise<KeyedCertificate> {
	const keys = await generateKeys();
	const now = new Date();
	const cert = await x509.X509CertificateGenerator.createSelfSigned({
		serialNumber: serial(),
		name: `CN=${opts.commonName}, O=WCWS`,
		notBefore: new Date(now.getTime() - 60_000),
		notAfter: new Date(now.getTime() + (opts.validityDays ?? 3650) * DAY_MS),
		signingAlgorithm: SIGN_ALG,
		keys,
		extensions: [
			new x509.BasicConstraintsExtension(true, 0, true),
			new x509.KeyUsagesExtension(
				x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
				true,
			),
			await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false),
		],
	});
	return { certPem: cert.toString("pem"), privateKeyPem: await exportPrivateKey(keys.privateKey) };
}

export async function createCsr(
	commonName: string,
): Promise<{ csrPem: string; privateKeyPem: string }> {
	const keys = await generateKeys();
	const csr = await x509.Pkcs10CertificateRequestGenerator.create({
		name: `CN=${commonName}`,
		keys,
		signingAlgorithm: SIGN_ALG,
	});
	return { csrPem: csr.toString("pem"), privateKeyPem: await exportPrivateKey(keys.privateKey) };
}

async function issue(args: {
	caCertPem: string;
	caKeyPem: string;
	publicKey: CryptoKey;
	subject: string;
	san: x509.JsonGeneralName[];
	eku: string;
	validityDays: number;
}): Promise<string> {
	const ca = new x509.X509Certificate(args.caCertPem);
	const signingKey = await importPrivateKey(args.caKeyPem);
	const now = new Date();
	const cert = await x509.X509CertificateGenerator.create({
		serialNumber: serial(),
		subject: args.subject,
		issuer: ca.subject,
		notBefore: new Date(now.getTime() - 60_000),
		notAfter: new Date(now.getTime() + args.validityDays * DAY_MS),
		signingAlgorithm: SIGN_ALG,
		publicKey: args.publicKey,
		signingKey,
		extensions: [
			new x509.BasicConstraintsExtension(false, undefined, true),
			new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
			new x509.ExtendedKeyUsageExtension([args.eku], false),
			new x509.SubjectAlternativeNameExtension(args.san, false),
			await x509.AuthorityKeyIdentifierExtension.create(ca, false),
			await x509.SubjectKeyIdentifierExtension.create(args.publicKey, false),
		],
	});
	return cert.toString("pem");
}

/** Issue a client certificate whose identity is the agent id (SPIFFE-style URI SAN). */
export async function signAgentCertificate(opts: {
	caCertPem: string;
	caKeyPem: string;
	csrPem: string;
	agentId: string;
	validityDays?: number;
}): Promise<string> {
	const csr = new x509.Pkcs10CertificateRequest(opts.csrPem);
	if (!(await csr.verify())) throw new CryptoError("CSR signature is invalid");
	return issue({
		caCertPem: opts.caCertPem,
		caKeyPem: opts.caKeyPem,
		publicKey: await csr.publicKey.export(),
		subject: `CN=${opts.agentId}, O=WCWS Agent`,
		san: [{ type: "url", value: `${SPIFFE_PREFIX}${opts.agentId}` }],
		eku: x509.ExtendedKeyUsage.clientAuth,
		validityDays: Math.min(opts.validityDays ?? 90, 365),
	});
}

export async function createServerCertificate(opts: {
	caCertPem: string;
	caKeyPem: string;
	hosts: string[];
	validityDays?: number;
}): Promise<KeyedCertificate> {
	const keys = await generateKeys();
	const isIp = (h: string) => /^[0-9.]+$/.test(h) || h.includes(":");
	const certPem = await issue({
		caCertPem: opts.caCertPem,
		caKeyPem: opts.caKeyPem,
		publicKey: keys.publicKey,
		subject: `CN=${opts.hosts[0] ?? "wcws-gateway"}, O=WCWS Gateway`,
		san: opts.hosts.map((h) => ({ type: isIp(h) ? "ip" : "dns", value: h })),
		eku: x509.ExtendedKeyUsage.serverAuth,
		validityDays: Math.min(opts.validityDays ?? 365, 825),
	});
	return { certPem, privateKeyPem: await exportPrivateKey(keys.privateKey) };
}

export function certSha256Fingerprint(certPem: string): string {
	const cert = new x509.X509Certificate(certPem);
	return createHash("sha256").update(Buffer.from(cert.rawData)).digest("hex");
}

/** Extract the agent id from a client certificate's SPIFFE URI SAN, or null if absent. */
export function agentIdFromCertificate(certPem: string): string | null {
	const cert = new x509.X509Certificate(certPem);
	const san = cert.getExtension(x509.SubjectAlternativeNameExtension);
	const uri = san?.names.items.find((n) => n.type === "url" && n.value.startsWith(SPIFFE_PREFIX));
	return uri ? uri.value.slice(SPIFFE_PREFIX.length) : null;
}

export async function certificateIsSignedBy(certPem: string, caCertPem: string): Promise<boolean> {
	const cert = new x509.X509Certificate(certPem);
	const ca = new x509.X509Certificate(caCertPem);
	return cert.verify({ publicKey: ca, signatureOnly: true });
}
