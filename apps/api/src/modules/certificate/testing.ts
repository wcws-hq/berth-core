import { generateKeyPairSync } from "node:crypto";
import { createCertificateAuthority, createServerCertificate } from "@wcws/crypto";

export type TestCertificate = {
	/** Leaf followed by its issuing CA, the order a chain must be uploaded in. */
	chainPem: string;
	leafPem: string;
	caPem: string;
	privateKeyPem: string;
};

/** A freshly issued ECDSA P-256 leaf for `hosts`, signed by a throwaway CA. `validityDays: 0` is already expired. */
export async function issueTestCertificate(
	hosts: string[],
	validityDays = 90,
): Promise<TestCertificate> {
	const ca = await createCertificateAuthority({ commonName: "Test CA" });
	const leaf = await createServerCertificate({
		caCertPem: ca.certPem,
		caKeyPem: ca.privateKeyPem,
		hosts,
		validityDays,
	});
	return {
		chainPem: `${leaf.certPem}${ca.certPem}`,
		leafPem: leaf.certPem,
		caPem: ca.certPem,
		privateKeyPem: leaf.privateKeyPem,
	};
}

/** An RSA key in PKCS#8 PEM form, for strength checks. */
export function rsaKeyPem(modulusLength: number): string {
	return generateKeyPairSync("rsa", { modulusLength }).privateKey.export({
		type: "pkcs8",
		format: "pem",
	}) as string;
}
