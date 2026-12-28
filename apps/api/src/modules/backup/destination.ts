import { isIP } from "node:net";
import type { Keyring } from "@wcws/crypto";
import { type backupTarget, type Envelope, toEnvelope } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	type BackupDestination,
	BackupDestinationSchema,
	isMetadataAddress,
} from "@wcws/shared";
import { z } from "zod";
import { iso } from "../../util";

const log = getLogger("backup.destination");

export const accessKeyAad = (id: string): string => `backup_target.access_key:${id}`;
export const secretKeyAad = (id: string): string => `backup_target.secret_key:${id}`;

const Name = z.string().trim().min(1).max(80);

/** Sub-directory of the node's backup directory. Relative, no `..`, no empty segments. */
const LocalPath = z
	.string()
	.trim()
	.min(1)
	.max(200)
	.regex(
		/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/,
		"relative path of plain segments",
	)
	.refine(
		(p) => !p.split("/").some((s) => s === "." || s === ".."),
		"must not contain . or .. segments",
	);

const Bucket = z
	.string()
	.trim()
	.regex(
		/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
		"3 to 63 lowercase letters, digits, dots and dashes",
	);
const Region = z
	.string()
	.trim()
	.regex(/^[A-Za-z0-9-]{1,32}$/, "a region such as us-east-1");
const Prefix = z
	.string()
	.trim()
	.max(200)
	.regex(
		/^([A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*)?$/,
		"relative path without leading or trailing slash",
	)
	.refine(
		(p) => !p.split("/").some((s) => s === "." || s === ".."),
		"must not contain . or .. segments",
	);
const Credential = z.string().min(1).max(512);

/** AWS-style metadata endpoints and equivalents: never a legitimate object store. */
const METADATA_HOSTS: Record<string, true> = {
	"metadata.google.internal": true,
	metadata: true,
	"instance-data": true,
	"instance-data.ec2.internal": true,
};

function blockedV4(o: readonly number[]): boolean {
	const [a = 0, b = 0] = o;
	return a === 0 || (a === 169 && b === 254) || a >= 224;
}

/** Link-local, unspecified, multicast and cloud-metadata addresses, IPv4-mapped forms included. */
function blockedAddress(host: string): boolean {
	// The shared list of cloud metadata services (AWS, GCP, Azure, Alibaba, Oracle, link-local), the same one the node enforces.
	if (isMetadataAddress(host)) return true;
	const kind = isIP(host);
	if (kind === 4) return blockedV4(host.split(".").map(Number));
	if (kind !== 6) return false;
	const lower = host.toLowerCase();
	if (lower === "::" || lower.startsWith("ff") || /^fe[89ab]/.test(lower)) return true;
	if (lower.startsWith("fd00:ec2:")) return true;
	// URL parsing turns ::ffff:1.2.3.4 into ::ffff:102:304, so the embedded address is read from the hex groups.
	const embedded = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (!embedded?.[1] || !embedded[2]) return false;
	const hi = Number.parseInt(embedded[1], 16);
	const lo = Number.parseInt(embedded[2], 16);
	return blockedV4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
}

/**
 * Custom S3 endpoints are connected to by the node, never by the control plane, so a LAN or
 * loopback MinIO is a legitimate target. What is refused is everything that could only be an
 * attempt to reach instance metadata or to smuggle something other than an object-store origin.
 */
export function assertSafeEndpoint(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new AppError("BAD_REQUEST", "The endpoint is not a valid URL.");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		throw new AppError("BAD_REQUEST", "The endpoint must be an http or https URL.");
	}
	if (url.username || url.password) {
		throw new AppError("BAD_REQUEST", "The endpoint must not contain credentials.");
	}
	if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
		throw new AppError(
			"BAD_REQUEST",
			"The endpoint must be an origin without path, query or fragment.",
		);
	}
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (
		Object.hasOwn(METADATA_HOSTS, host) ||
		host.endsWith(".metadata.google.internal") ||
		blockedAddress(host)
	) {
		throw new AppError("BAD_REQUEST", "That endpoint points at an address that is not allowed.");
	}
	return url.origin;
}

export const DestinationCreateInput = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("local"), name: Name, path: LocalPath }),
	z.object({
		kind: z.literal("s3"),
		name: Name,
		endpoint: z.string().trim().max(512).optional(),
		region: Region,
		bucket: Bucket,
		prefix: Prefix.default(""),
		forcePathStyle: z.boolean().default(false),
		accessKeyId: Credential,
		secretAccessKey: Credential,
	}),
]);
export type DestinationCreateInput = z.infer<typeof DestinationCreateInput>;

export const DestinationUpdateInput = z.object({
	id: z.string().min(1).max(64),
	name: Name.optional(),
	path: LocalPath.optional(),
	/** Null removes the custom endpoint (plain AWS S3). */
	endpoint: z.string().trim().max(512).nullable().optional(),
	region: Region.optional(),
	bucket: Bucket.optional(),
	prefix: Prefix.optional(),
	forcePathStyle: z.boolean().optional(),
	accessKeyId: Credential.optional(),
	secretAccessKey: Credential.optional(),
});
export type DestinationUpdateInput = z.infer<typeof DestinationUpdateInput>;

type TargetRow = typeof backupTarget.$inferSelect;

/** Non-secret settings only. Credentials have no field here by construction. */
export const toDestinationDto = (r: Omit<TargetRow, "accessKey" | "secretKey">) => ({
	id: r.id,
	name: r.name,
	kind: r.kind as "local" | "s3",
	config: r.config,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

export function s3Config(
	input: Extract<DestinationCreateInput, { kind: "s3" }>,
): Record<string, string> {
	return {
		...(input.endpoint ? { endpoint: assertSafeEndpoint(input.endpoint) } : {}),
		region: input.region,
		bucket: input.bucket,
		prefix: input.prefix,
		forcePathStyle: String(input.forcePathStyle),
	};
}

export const encryptCredential = (keyring: Keyring, value: string, aad: string): Envelope =>
	toEnvelope(keyring.encrypt(value, aad));

/**
 * The destination as the agent expects it, with credentials decrypted. Only used to build a signed
 * `backup.*` command; the result must never be logged or returned to a client.
 */
export function resolveDestination(keyring: Keyring, row: TargetRow): BackupDestination {
	if (row.kind === "local") {
		return BackupDestinationSchema.parse({ type: "local", path: row.config.path });
	}
	try {
		return BackupDestinationSchema.parse({
			type: "s3",
			...(row.config.endpoint ? { endpoint: row.config.endpoint } : {}),
			region: row.config.region,
			bucket: row.config.bucket,
			prefix: row.config.prefix ?? "",
			forcePathStyle: row.config.forcePathStyle === "true",
			accessKeyId: keyring.decrypt(row.accessKey, accessKeyAad(row.id)),
			secretAccessKey: keyring.decrypt(row.secretKey, secretKeyAad(row.id)),
		});
	} catch (e) {
		log.error({ err: e, targetId: row.id }, "backup destination could not be resolved");
		throw new AppError("INTERNAL", "The backup destination credentials could not be read");
	}
}
