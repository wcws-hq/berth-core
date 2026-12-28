import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { dnsLabel, scopeName } from "@wcws/runtime";
import { AppError, type DeliveredCertificate, type WorkloadRef } from "@wcws/shared";
import { EDGE_CERTS_MOUNT, EDGE_CERTS_VOLUME, EDGE_GID, EDGE_UID } from "./constants";
import type { Engine } from "./engine";
import { buildTar, type TarEntry } from "./tar";

type FileEntry = Extract<TarEntry, { type: "file" }>;

/** Absolute paths inside the proxy container. */
export type CertificateFiles = { certFile: string; keyFile: string };

/** Short so `<dir>/<hash>.key` fits the 100 byte archive name limit. */
export function certDirName(ref: WorkloadRef): string {
	return dnsLabel(`${scopeName(ref)}-${ref.name}`, 60);
}

function contentHash(cert: DeliveredCertificate): string {
	return createHash("sha256")
		.update(cert.certificatePem)
		.update("\0")
		.update(cert.privateKeyPem)
		.digest("hex")
		.slice(0, 16);
}

/** File names depend on the content, so a rotated certificate gets a new path and the proxy reloads it. */
export function certificateFileNames(cert: DeliveredCertificate): { cert: string; key: string } {
	const hash = contentHash(cert);
	return { cert: `${hash}.crt`, key: `${hash}.key` };
}

export function certificateFiles(ref: WorkloadRef, cert: DeliveredCertificate): CertificateFiles {
	const names = certificateFileNames(cert);
	const dir = `${EDGE_CERTS_MOUNT}/${certDirName(ref)}`;
	return { certFile: `${dir}/${names.cert}`, keyFile: `${dir}/${names.key}` };
}

/**
 * Checks what the control plane already checked: the key belongs to the certificate and the certificate has
 * not expired. Messages name the certificate id only, never any PEM content.
 */
export function validateCertificates(
	certificates: readonly DeliveredCertificate[],
	now: number = Date.now(),
): void {
	for (const c of certificates) {
		let x509: X509Certificate;
		try {
			x509 = new X509Certificate(c.certificatePem);
		} catch {
			throw new AppError("BAD_REQUEST", `Certificate ${c.id} is not a valid X.509 certificate.`);
		}
		let matches: boolean;
		try {
			matches = x509.checkPrivateKey(createPrivateKey(c.privateKeyPem));
		} catch {
			throw new AppError(
				"BAD_REQUEST",
				`The private key of certificate ${c.id} could not be read.`,
			);
		}
		if (!matches) {
			throw new AppError("BAD_REQUEST", `The private key does not match certificate ${c.id}.`);
		}
		if (Date.parse(x509.validTo) <= now) {
			throw new AppError("BAD_REQUEST", `Certificate ${c.id} has expired.`);
		}
	}
}

/** Archive for the certificate volume: a private directory per workload, files readable by the proxy user only. */
export function certificateEntries(
	ref: WorkloadRef,
	certificates: readonly DeliveredCertificate[],
): TarEntry[] {
	const dir = certDirName(ref);
	const owner = { uid: EDGE_UID, gid: EDGE_GID };
	const entries: TarEntry[] = [{ type: "dir", name: dir, mode: 0o700, ...owner }];
	for (const c of certificates) {
		const names = certificateFileNames(c);
		entries.push(
			{
				type: "file",
				name: `${dir}/${names.cert}`,
				mode: 0o600,
				...owner,
				content: Buffer.from(c.certificatePem, "utf8"),
			},
			{
				type: "file",
				name: `${dir}/${names.key}`,
				mode: 0o600,
				...owner,
				content: Buffer.from(c.privateKeyPem, "utf8"),
			},
		);
	}
	return entries;
}

/**
 * Writes the certificate files a workload needs into the proxy's certificate volume. File names are derived from the
 * content, so a file that already exists with the right size is the same file and is left alone: the engine replaces
 * a file by deleting and recreating it, and the proxy reads these files whenever its routing configuration reloads,
 * possibly while a redeploy rewrites them. Only missing (or cut short) files are written. Nothing here logs content.
 */
export async function installCertificates(
	engine: Pick<Engine, "statVolumeFiles" | "putArchive">,
	ref: WorkloadRef,
	certificates: readonly DeliveredCertificate[],
): Promise<void> {
	const entries = certificateEntries(ref, certificates);
	const files = entries.filter((e): e is FileEntry => e.type === "file");
	const present = await engine.statVolumeFiles(
		EDGE_CERTS_VOLUME,
		files.map((f) => `/mnt/${f.name}`),
	);
	const missing = files.filter((f) => present.get(`/mnt/${f.name}`) !== f.content.length);
	if (missing.length === 0) return;
	const dirs = entries.filter((e) => e.type === "dir");
	await engine.putArchive(EDGE_CERTS_VOLUME, buildTar([...dirs, ...missing]));
}
