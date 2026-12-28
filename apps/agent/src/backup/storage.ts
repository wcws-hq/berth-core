import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, mkdir, realpath, rm, stat } from "node:fs/promises";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { AppError, type BackupDestination } from "@wcws/shared";
import { isNotFound } from "../config";
import { type ProbeNetwork, systemProbeNetwork, validatedAddresses } from "../probe";

const PART_SIZE = 8 * 1024 * 1024;
const S3_CONNECT_TIMEOUT_MS = 15_000;
const S3_IDLE_TIMEOUT_MS = 120_000;

export interface BackupStore {
	/** Store `body` under `key` (relative to the destination). Never leaves a partial object behind. */
	put(key: string, body: Readable, signal: AbortSignal): Promise<void>;
	open(key: string, signal: AbortSignal): Promise<Readable>;
	/** Delete the object. Resolves false when a local object was already gone; S3 deletes are idempotent. */
	remove(key: string, signal: AbortSignal): Promise<boolean>;
	close(): Promise<void>;
}

/** Relative, forward-slash paths without `..`, absolute roots, backslashes or NUL. */
export function assertSafeRelativePath(path: string, what: string): void {
	const bad =
		path.length === 0 ||
		path.length > 1024 ||
		path.includes("\0") ||
		path.includes("\\") ||
		isAbsolute(path) ||
		path.split("/").includes("..");
	if (bad) throw new AppError("BAD_REQUEST", `The ${what} is not a safe relative path.`);
}

function resolveInside(root: string, ...parts: Array<[what: string, path: string]>): string {
	for (const [what, path] of parts) assertSafeRelativePath(path, what);
	const full = resolve(root, ...parts.map(([, p]) => p));
	if (!full.startsWith(`${resolve(root)}${sep}`)) {
		throw new AppError("BAD_REQUEST", "The path escapes the backup directory.");
	}
	return full;
}

async function assertRealInside(root: string, path: string): Promise<void> {
	const [realRoot, realPath] = await Promise.all([realpath(root), realpath(path)]);
	if (realPath !== realRoot && !realPath.startsWith(`${realRoot}${sep}`)) {
		throw new AppError("BAD_REQUEST", "The path escapes the backup directory.");
	}
}

class LocalStore implements BackupStore {
	constructor(
		private readonly root: string,
		private readonly subdir: string,
	) {}

	private target(key: string): string {
		return resolveInside(this.root, ["destination path", this.subdir], ["object key", key]);
	}

	async put(key: string, body: Readable, signal: AbortSignal): Promise<void> {
		const full = this.target(key);
		await mkdir(dirname(full), { recursive: true, mode: 0o700 });
		await assertRealInside(this.root, dirname(full));
		const tmp = `${full}.${randomBytes(6).toString("hex")}.partial`;
		try {
			await pipeline(body, createWriteStream(tmp, { flags: "wx", mode: 0o600 }), { signal });
			// link() refuses to overwrite, so an existing backup is never clobbered.
			await link(tmp, full).catch((e: unknown) => {
				if (typeof e === "object" && e !== null && "code" in e && e.code === "EEXIST") {
					throw new AppError("CONFLICT", "A backup object with this key already exists.");
				}
				throw e;
			});
		} finally {
			await rm(tmp, { force: true });
		}
	}

	async open(key: string): Promise<Readable> {
		const full = this.target(key);
		try {
			await assertRealInside(this.root, full);
			if (!(await stat(full)).isFile())
				throw new AppError("NOT_FOUND", "The backup object does not exist.");
		} catch (e) {
			if (isNotFound(e)) throw new AppError("NOT_FOUND", "The backup object does not exist.");
			throw e;
		}
		return createReadStream(full);
	}

	async remove(key: string): Promise<boolean> {
		const full = this.target(key);
		try {
			await assertRealInside(this.root, full);
		} catch (e) {
			if (isNotFound(e)) return false;
			throw e;
		}
		// lstat, not stat: a symlink is never followed or deleted through.
		if (!(await lstat(full)).isFile()) {
			throw new AppError("BAD_REQUEST", "The backup object is not a regular file.");
		}
		await rm(full, { force: true });
		return true;
	}

	async close(): Promise<void> {}
}

/** What reaching an object store needs from the network: name resolution. The probe runner's network provides it. */
export type EndpointNetwork = Pick<ProbeNetwork, "resolve">;

/**
 * The node connects to a custom S3 endpoint itself, so an object store on a LAN or loopback is fine (the rule the
 * control plane applies when the endpoint is saved) while cloud metadata and link-local addresses never are. That check
 * reads the endpoint's text; here the name is resolved and every address it stands for has to pass, with the same
 * guarded resolver the probe runner uses.
 */
async function assertEndpointAllowed(
	endpoint: string | undefined,
	network: EndpointNetwork,
): Promise<void> {
	if (!endpoint) return;
	try {
		await validatedAddresses(network, new URL(endpoint).hostname, true);
	} catch (e) {
		if (e instanceof AppError && e.code === "POLICY_VIOLATION") {
			throw new AppError(
				"POLICY_VIOLATION",
				"The backup endpoint points at an address that is not allowed from this node.",
			);
		}
		throw e;
	}
}

/** A resolver for the S3 client's sockets that refuses what `assertEndpointAllowed` refuses. */
function guardedLookup(network: EndpointNetwork): LookupFunction {
	return (hostname, options, callback) => {
		validatedAddresses(network, hostname, true).then(
			(addresses) => {
				const found = addresses.map((address) => ({ address, family: isIP(address) }));
				const first = found[0];
				if (options.all || !first) callback(null, found);
				else callback(null, first.address, first.family);
			},
			(err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), ""),
		);
	};
}

class S3Store implements BackupStore {
	private readonly client: S3Client;
	private readonly prefix: string;

	constructor(
		private readonly dest: Extract<BackupDestination, { type: "s3" }>,
		private readonly network: EndpointNetwork,
	) {
		this.client = new S3Client({
			region: dest.region,
			endpoint: dest.endpoint,
			forcePathStyle: dest.forcePathStyle,
			credentials: { accessKeyId: dest.accessKeyId, secretAccessKey: dest.secretAccessKey },
			// S3-compatible stores (MinIO, R2, B2) reject or mishandle the newer default checksums.
			requestChecksumCalculation: "WHEN_REQUIRED",
			responseChecksumValidation: "WHEN_REQUIRED",
			requestHandler: {
				connectionTimeout: S3_CONNECT_TIMEOUT_MS,
				requestTimeout: S3_IDLE_TIMEOUT_MS,
				// Every connection resolves the endpoint through the guard, so a name that answers differently between the
				// check and the connection (DNS rebinding) cannot reach an address the guard refuses.
				httpAgent: new HttpAgent({ lookup: guardedLookup(network) }),
				httpsAgent: new HttpsAgent({ lookup: guardedLookup(network) }),
			},
		});
		this.prefix = dest.prefix.replace(/^\/+|\/+$/g, "");
		if (this.prefix) assertSafeRelativePath(this.prefix, "S3 prefix");
	}

	private objectKey(key: string): string {
		assertSafeRelativePath(key, "object key");
		return this.prefix ? `${this.prefix}/${key}` : key;
	}

	async put(key: string, body: Readable, signal: AbortSignal): Promise<void> {
		await assertEndpointAllowed(this.dest.endpoint, this.network);
		const upload = new Upload({
			client: this.client,
			params: {
				Bucket: this.dest.bucket,
				Key: this.objectKey(key),
				Body: body,
				ContentType: "application/octet-stream",
			},
			partSize: PART_SIZE,
			queueSize: 2,
			leavePartsOnError: false,
		});
		const onAbort = () => void upload.abort();
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await upload.done();
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	async open(key: string, signal: AbortSignal): Promise<Readable> {
		await assertEndpointAllowed(this.dest.endpoint, this.network);
		const out = await this.client
			.send(new GetObjectCommand({ Bucket: this.dest.bucket, Key: this.objectKey(key) }), {
				abortSignal: signal,
			})
			.catch((e: unknown) => {
				if (typeof e === "object" && e !== null && "name" in e && e.name === "NoSuchKey") {
					throw new AppError("NOT_FOUND", "The backup object does not exist.");
				}
				throw e;
			});
		if (!(out.Body instanceof Readable))
			throw new AppError("RUNTIME_ERROR", "The object store returned no data.");
		return out.Body;
	}

	async remove(key: string, signal: AbortSignal): Promise<boolean> {
		await assertEndpointAllowed(this.dest.endpoint, this.network);
		await this.client.send(
			new DeleteObjectCommand({ Bucket: this.dest.bucket, Key: this.objectKey(key) }),
			{ abortSignal: signal },
		);
		return true;
	}

	async close(): Promise<void> {
		this.client.destroy();
	}
}

export function createStore(
	destination: BackupDestination,
	dataDir: string,
	network: EndpointNetwork = systemProbeNetwork,
): BackupStore {
	if (destination.type === "local")
		return new LocalStore(join(dataDir, "backups"), destination.path);
	return new S3Store(destination, network);
}
