import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { CERT_PEM_MAX, KEY_PEM_MAX } from "@wcws/shared";

/* Pure model for Settings > Certificates: wording, the status badge and the client-side sanity
 * checks of the upload form. The API parses and validates the pair; these checks only catch the
 * obvious mix-ups before a request is made. */

/** Straight from the API, so a contract change fails the typecheck here. */
export type CertificateDto = inferRouterOutputs<AppRouter>["certificate"]["list"]["items"][number];
export type CertificateStatus = CertificateDto["status"];

/** Days left at or below which the API reports `expiring`. Shown in the copy only. */
export const EXPIRING_DAYS = 30;

export const STATUS_META: Record<
	CertificateStatus,
	{ label: string; tone: "success" | "warn" | "danger" }
> = {
	valid: { label: "Valid", tone: "success" },
	expiring: { label: "Expiring", tone: "warn" },
	expired: { label: "Expired", tone: "danger" },
};

export function daysLeftLabel(status: CertificateStatus, daysLeft: number): string {
	if (status === "expired") {
		const ago = Math.abs(Math.trunc(daysLeft));
		return ago === 0 ? "Expired today" : `Expired ${ago} ${ago === 1 ? "day" : "days"} ago`;
	}
	const days = Math.max(0, Math.floor(daysLeft));
	if (days === 0) return "Expires today";
	return `${days} ${days === 1 ? "day" : "days"} left`;
}

export function keyLabel(keyType: CertificateDto["keyType"], keyBits: number): string {
	return keyType === "rsa" ? `RSA ${keyBits}` : `EC ${keyBits}`;
}

/** "3 services" or the names, for the used-by column and the delete warning. */
export function usedByLabel(usedBy: readonly { name: string }[]): string {
	if (usedBy.length === 0) return "Not used";
	return usedBy.length === 1 ? "1 service" : `${usedBy.length} services`;
}

/* ------------------------------------------------------------------ upload form */

export interface UploadValues {
	name: string;
	certificatePem: string;
	privateKeyPem: string;
}

export type UploadField = keyof UploadValues;
export type UploadErrors = Partial<Record<UploadField, string>>;

const CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;
const KEY_BLOCK =
	/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC )?PRIVATE KEY-----/;

export function validateUpload(values: UploadValues): UploadErrors {
	const errors: UploadErrors = {};
	if (values.name.trim() === "") errors.name = "Give the certificate a name.";
	else if (values.name.trim().length > 64) errors.name = "At most 64 characters.";

	const cert = values.certificatePem.trim();
	if (cert === "") errors.certificatePem = "Paste or load the certificate chain.";
	else if (cert.includes("PRIVATE KEY-----"))
		errors.certificatePem = "This looks like a private key. Put the certificate chain here.";
	else if (!CERT_BLOCK.test(cert))
		errors.certificatePem = "Expected a PEM certificate starting with -----BEGIN CERTIFICATE-----.";
	else if (cert.length > CERT_PEM_MAX)
		errors.certificatePem = `The chain is larger than ${CERT_PEM_MAX / 1024} KiB.`;

	const key = values.privateKeyPem.trim();
	if (key === "") errors.privateKeyPem = "Paste or load the private key.";
	else if (key.includes("BEGIN ENCRYPTED PRIVATE KEY"))
		errors.privateKeyPem =
			"This key is passphrase protected. Remove the passphrase first, for example with openssl pkey -in key.pem -out plain.pem.";
	else if (key.includes("BEGIN CERTIFICATE-----"))
		errors.privateKeyPem = "This looks like a certificate. Put the private key here.";
	else if (!KEY_BLOCK.test(key))
		errors.privateKeyPem = "Expected a PEM private key starting with -----BEGIN PRIVATE KEY-----.";
	else if (key.length > KEY_PEM_MAX)
		errors.privateKeyPem = `The key is larger than ${KEY_PEM_MAX / 1024} KiB.`;
	return errors;
}

/** The exact input of `certificate.create`; PEMs are trimmed the way the API trims them. */
export function toCreateInput(values: UploadValues): UploadValues {
	return {
		name: values.name.trim(),
		certificatePem: values.certificatePem.trim(),
		privateKeyPem: values.privateKeyPem.trim(),
	};
}

/** Files larger than this are refused before they are read into memory. */
export const MAX_PEM_FILE_BYTES = CERT_PEM_MAX;

/** A default certificate name from a loaded file name ("example.com-fullchain.pem" gives "example.com"). */
export function suggestName(fileName: string): string {
	return fileName
		.replace(/\.(pem|crt|cer|key)$/i, "")
		.replace(/[_-]?(fullchain|chain|cert|certificate|privkey|key)$/i, "")
		.trim()
		.slice(0, 64);
}
