import { createHash, createPrivateKey, timingSafeEqual, X509Certificate } from "node:crypto";
import { agentIdFromCertificate, certificateIsSignedBy } from "@wcws/crypto";

const CLIENT_AUTH_OID = "1.3.6.1.5.5.7.3.2";

/** A certificate that must not be trusted. Messages are safe to show and carry no key material. */
export class CertificateCheckError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CertificateCheckError";
	}
}

export function sha256Hex(raw: Buffer): string {
	return createHash("sha256").update(raw).digest("hex");
}

export function constantTimeEqualHex(a: string, b: string): boolean {
	const ba = Buffer.from(a, "hex");
	const bb = Buffer.from(b, "hex");
	return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Everything that can be checked about a freshly issued client certificate without the network:
 * the CA is the pinned one, the certificate is signed by it, carries this agent's id, is valid now,
 * is for client authentication, and belongs to the private key we generated for it.
 */
export async function assertIssuedCertificate(input: {
	certPem: string;
	caPem: string;
	agentId: string;
	keyPem: string;
	caSha256: string;
	now: number;
}): Promise<void> {
	let ca: X509Certificate;
	let cert: X509Certificate;
	try {
		ca = new X509Certificate(input.caPem);
		cert = new X509Certificate(input.certPem);
	} catch {
		throw new CertificateCheckError("it contains an unreadable certificate.");
	}
	if (!constantTimeEqualHex(sha256Hex(ca.raw), input.caSha256)) {
		throw new CertificateCheckError("its CA does not match the pinned CA.");
	}
	if (!(await certificateIsSignedBy(input.certPem, input.caPem))) {
		throw new CertificateCheckError("the client certificate is not signed by the pinned CA.");
	}
	if (agentIdFromCertificate(input.certPem) !== input.agentId) {
		throw new CertificateCheckError("the certificate does not carry the agent id.");
	}
	if (
		new Date(cert.validFrom).getTime() > input.now ||
		new Date(cert.validTo).getTime() < input.now
	) {
		throw new CertificateCheckError("the client certificate is not valid at this time.");
	}
	if (!cert.keyUsage?.includes(CLIENT_AUTH_OID)) {
		throw new CertificateCheckError("the certificate is not valid for client authentication.");
	}
	if (!cert.checkPrivateKey(createPrivateKey(input.keyPem))) {
		throw new CertificateCheckError("the certificate was issued for a different key.");
	}
}
