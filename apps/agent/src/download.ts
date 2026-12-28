import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { pipeline, type Readable, Transform } from "node:stream";
import { promisify } from "node:util";
import { AppError } from "@wcws/shared";
import type { TlsClientOptions } from "./http";
import { errorMessage } from "./util";

const pipe = promisify(pipeline);

const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;
const ERROR_BODY_MAX = 4096;

export type DownloadResult = { sha256: string; bytes: number };

/**
 * Hashes and counts what passes through and refuses to let more than `limit` bytes through. Given the digest to
 * `expect`, it also fails at the end of the stream unless exactly `limit` bytes with that digest went by.
 */
class Limited extends Transform {
	bytes = 0;
	private readonly hash = createHash("sha256");

	constructor(
		private readonly limit: number,
		private readonly what: string,
		private readonly expect?: string,
	) {
		super();
	}

	override _transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (err?: Error | null, data?: Buffer) => void,
	): void {
		this.bytes += chunk.length;
		if (this.bytes > this.limit) {
			done(new AppError("BAD_REQUEST", `The ${this.what} is larger than announced.`));
			return;
		}
		this.hash.update(chunk);
		done(null, chunk);
	}

	override _flush(done: (err?: Error | null) => void): void {
		if (this.expect !== undefined && (this.bytes !== this.limit || this.digest() !== this.expect)) {
			done(
				new AppError(
					"BAD_REQUEST",
					`The downloaded ${this.what} does not match its recorded digest and size, so it was discarded.`,
				),
			);
			return;
		}
		done();
	}

	digest(): string {
		return this.hash.digest("hex");
	}
}

type DownloadOptions = { maxBytes: number; signal: AbortSignal; what: string };

/**
 * GET over verified TLS (the gateway's own CA only, this agent's client certificate). Resolves with the response
 * once it is a 200 that announces at most `maxBytes`. Redirects are never followed. Anything but a 200 is an error
 * carrying the gateway's message. `what` names the thing in error messages ("source", "release file", "dump").
 */
function openDownload(
	url: string,
	tls: TlsClientOptions,
	opts: DownloadOptions,
): Promise<IncomingMessage> {
	const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
	const req = request(
		url,
		{
			method: "GET",
			ca: tls.ca,
			cert: tls.cert,
			key: tls.key,
			rejectUnauthorized: true,
			minVersion: "TLSv1.2",
			agent: false,
			timeout: DOWNLOAD_IDLE_TIMEOUT_MS,
			signal: opts.signal,
			headers: { accept: "application/octet-stream" },
		},
		(res) => {
			if (res.statusCode !== 200) {
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					if (size < ERROR_BODY_MAX) chunks.push(chunk);
					size += chunk.length;
				});
				res.once("end", () => {
					const text = Buffer.concat(chunks).toString("utf8").slice(0, 300);
					reject(
						new AppError(
							res.statusCode === 404 || res.statusCode === 403 ? "FORBIDDEN" : "RUNTIME_ERROR",
							`The control plane refused the ${opts.what} download (HTTP ${res.statusCode ?? 0})${text ? `: ${text}` : ""}`,
						),
					);
				});
				return;
			}
			const announced = Number(res.headers["content-length"]);
			if (!Number.isInteger(announced) || announced > opts.maxBytes) {
				res.destroy();
				reject(new AppError("BAD_REQUEST", `The ${opts.what} download has an unexpected size.`));
				return;
			}
			resolve(res);
		},
	);
	req.once("timeout", () =>
		req.destroy(new AppError("AGENT_TIMEOUT", `The ${opts.what} download stalled.`)),
	);
	req.once("error", (e) =>
		reject(e instanceof AppError ? e : new AppError("RUNTIME_ERROR", errorMessage(e))),
	);
	req.end();
	return promise;
}

/**
 * Downloads into a new file (mode 0600, never overwrites). The body is hashed and counted while it streams; the
 * caller compares the digest with the one it was told to expect.
 */
export async function downloadToFile(
	url: string,
	tls: TlsClientOptions,
	file: string,
	opts: DownloadOptions,
): Promise<DownloadResult> {
	const res = await openDownload(url, tls, opts);
	const meter = new Limited(opts.maxBytes, opts.what);
	await pipe(res, meter, createWriteStream(file, { flags: "wx", mode: 0o600 }));
	return { sha256: meter.digest(), bytes: meter.bytes };
}

/**
 * Downloads as a stream, for a consumer that writes the bytes somewhere other than a file of this process. The
 * stream fails at its end unless it carried exactly `sizeBytes` bytes that hash to `sha256`, so a consumer that saw
 * it end cleanly holds the announced content and nothing else.
 */
export async function downloadStream(
	url: string,
	tls: TlsClientOptions,
	opts: { sizeBytes: number; sha256: string; signal: AbortSignal; what: string },
): Promise<Readable> {
	const res = await openDownload(url, tls, { ...opts, maxBytes: opts.sizeBytes });
	const meter = new Limited(opts.sizeBytes, opts.what, opts.sha256);
	// A failed download destroys `meter` with its error, which is how the consumer learns of it.
	pipeline(res, meter, () => undefined);
	return meter;
}
