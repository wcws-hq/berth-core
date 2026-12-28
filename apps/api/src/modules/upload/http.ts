import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { inspectArchive, sniffFile } from "@wcws/archive";
import { upload } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, newId, UPLOAD_MAX_BYTES, type UploadSummary } from "@wcws/shared";
import type { Context, Hono } from "hono";
import { audit } from "../../audit";
import { CLIENT_IP_HEADER } from "../../auth";
import { createContext } from "../../context";
import type { Deps } from "../../deps";
import type { AppEnv } from "../../http/request";
import { storedBytes, uploadFilePath, uploadPartPath } from "./service";

const log = getLogger("upload");

/** Registered REST routes of this module; `upload.test.ts` proves each one is mounted. */
export const UPLOAD_ROUTES = [{ method: "POST", path: "/api/uploads" }] as const;

/** What one user may upload per window. An archive takes a build to be useful, so this is generous. */
const USER_RULE = { max: 20, windowSec: 600 };
/** Everything an organization may keep stored at once (unattached uploads expire on their own). */
export const ORG_UPLOAD_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
const FILENAME_MAX = 255;

/** Thrown from the meter when the body is longer than the cap, so the route can answer 413. */
class TooLargeError extends Error {}

/** Counts and hashes everything that passes and stops the stream the moment it exceeds `limit` bytes. */
class Meter extends Transform {
	bytes = 0;
	private readonly hash = createHash("sha256");

	constructor(private readonly limit: number) {
		super();
	}

	override _transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (err?: Error | null, data?: Buffer) => void,
	): void {
		this.bytes += chunk.length;
		if (this.bytes > this.limit) {
			done(new TooLargeError());
			return;
		}
		this.hash.update(chunk);
		done(null, chunk);
	}

	digest(): string {
		return this.hash.digest("hex");
	}
}

const fail = (c: Context<AppEnv>, status: 400 | 401 | 403 | 413 | 415 | 429 | 500, error: string) =>
	c.json({ error }, status);

/** A display name from the header: the last path segment, no control characters, bounded. Never used as a path. */
export function displayFilename(raw: string | undefined): string | null {
	if (!raw) return null;
	let decoded = raw;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		// Not percent-encoded: use as sent.
	}
	const name = (decoded.split(/[\\/]/).at(-1) ?? "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.trim()
		.slice(0, FILENAME_MAX);
	return name.length > 0 ? name : null;
}

type Stored = { sha256: string; size: number };

/** Stream the request body to `part`, hashing and counting as it goes, never holding more than a chunk. */
async function streamToDisk(body: ReadableStream<Uint8Array>, part: string): Promise<Stored> {
	const meter = new Meter(UPLOAD_MAX_BYTES);
	await pipeline(
		Readable.fromWeb(body as unknown as NodeReadableStream),
		meter,
		createWriteStream(part, { flags: "wx", mode: 0o600 }),
	);
	return { sha256: meter.digest(), size: meter.bytes };
}

/**
 * `POST /api/uploads`: the raw archive is the request body (`X-Upload-Filename` carries its name for display).
 * Authenticated by session or API key with `service:create` or `service:update`, subject to the same Origin
 * rule as every state-changing route (the app's CSRF middleware runs first). The body is streamed to disk under
 * a 200 MiB cap with its SHA-256, recognised by content (never by the name or content type), validated against
 * the archive safety rules without extracting anything, and only then stored and recorded for the organization.
 */
export function mountUploadRoutes(app: Hono<AppEnv>, deps: Deps): void {
	app.post("/api/uploads", async (c) => {
		const requestId = c.get("requestId");
		const ip = c.get("clientIp");
		const headers = new Headers(c.req.raw.headers);
		headers.set(CLIENT_IP_HEADER, ip);
		headers.set("x-request-id", requestId);
		const ctx = await createContext(deps, { requestId, ip, headers, resHeaders: new Headers() });
		if (!ctx.user) return fail(c, 401, "Sign in required");
		if (!ctx.org) return fail(c, 403, "No active organization");
		if (!ctx.perms.has("service:create") && !ctx.perms.has("service:update")) {
			log.warn({ userId: ctx.user.id, orgId: ctx.org.orgId }, "upload permission denied");
			return fail(c, 403, "You do not have permission to do this");
		}
		const limit = deps.limiter.hit(`upload:${ctx.user.id}`, USER_RULE);
		if (!limit.ok) {
			c.header("retry-after", String(limit.retryAfterSec));
			return fail(c, 429, `Too many uploads. Try again in ${limit.retryAfterSec}s.`);
		}

		const declaredHeader = c.req.header("content-length");
		const declared = declaredHeader === undefined ? null : Number(declaredHeader);
		if (declared !== null && (!Number.isInteger(declared) || declared < 0)) {
			return fail(c, 400, "The Content-Length header is not valid.");
		}
		if (declared !== null && declared > UPLOAD_MAX_BYTES) {
			return fail(c, 413, "The archive is larger than 200 MiB.");
		}
		const body = c.req.raw.body;
		if (!body || declared === 0) return fail(c, 400, "The request has no archive in its body.");
		const orgId = ctx.org.orgId;
		if (
			(await storedBytes(deps.db, orgId)) + (declared ?? UPLOAD_MAX_BYTES) >
			ORG_UPLOAD_QUOTA_BYTES
		) {
			return fail(
				c,
				413,
				"Your organization stores too many uploaded archives. Delete unused ones first.",
			);
		}

		const id = newId("upl");
		const part = uploadPartPath(deps.config, id);
		const final = uploadFilePath(deps.config, id);
		await mkdir(deps.config.paths.uploads, { recursive: true, mode: 0o700 });
		try {
			let stored: Stored;
			try {
				stored = await streamToDisk(body, part);
			} catch (e) {
				if (e instanceof TooLargeError) return fail(c, 413, "The archive is larger than 200 MiB.");
				log.warn(
					{ userId: ctx.user.id, err: e instanceof Error ? e.message : String(e) },
					"upload aborted",
				);
				return fail(c, 400, "The upload was interrupted.");
			}
			if (stored.size === 0) return fail(c, 400, "The request has no archive in its body.");
			const format = await sniffFile(part);
			if (!format) {
				return fail(c, 415, "Only .zip and .tar.gz archives are accepted.");
			}
			let summary: Pick<UploadSummary, "entries" | "preview" | "detected">;
			try {
				summary = await inspectArchive(part, format);
			} catch (e) {
				if (e instanceof AppError && e.code === "BAD_REQUEST") return fail(c, 400, e.message);
				throw e;
			}
			await rename(part, final);
			const filename = displayFilename(c.req.header("x-upload-filename"));
			try {
				await deps.db.transaction(async (tx) => {
					await tx.insert(upload).values({
						id,
						organizationId: orgId,
						sha256: stored.sha256,
						sizeBytes: stored.size,
						format,
						entries: summary.entries,
						filename,
						summary: { preview: summary.preview, detected: summary.detected },
						createdBy: ctx.user?.id ?? null,
					});
					await audit.record(
						ctx,
						{
							action: "upload.create",
							resourceType: "upload",
							resourceId: id,
							resourceName: filename ?? id,
							metadata: {
								sha256: stored.sha256,
								size: stored.size,
								format,
								entries: summary.entries,
							},
						},
						tx,
					);
				});
			} catch (e) {
				await rm(final, { force: true });
				throw e;
			}
			const result: UploadSummary = {
				uploadId: id,
				sha256: stored.sha256,
				size: stored.size,
				entries: summary.entries,
				format,
				preview: summary.preview,
				detected: summary.detected,
			};
			return c.json(result, 201);
		} catch (e) {
			log.error({ err: e, userId: ctx.user.id }, "storing an upload failed");
			return fail(c, 500, "The upload could not be stored.");
		} finally {
			await rm(part, { force: true });
		}
	});
}
