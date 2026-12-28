import { Readable } from "node:stream";
import { getLogger } from "@wcws/logger";
import { AppError } from "@wcws/shared";
import type { Context, Hono } from "hono";
import { audit } from "../../audit";
import { CLIENT_IP_HEADER } from "../../auth";
import { createContext } from "../../context";
import type { Deps } from "../../deps";
import type { AppEnv } from "../../http/request";
import { holdsOperatorPermission, OPERATOR_REFUSAL } from "../../operator";
import { acquireDump, backupFileName, type PlatformBackupDeps, startEncryptedDump } from "./backup";
import { requirePgDump } from "./dump";

const log = getLogger("platform.backup");

/** Registered REST routes of this module; `platform.test.ts` proves each one is mounted. */
export const PLATFORM_ROUTES = [{ method: "POST", path: "/api/platform/backup/download" }] as const;

/** What one owner may download per window. A dump is heavy and the result is the keys to the kingdom. */
const USER_RULE = { max: 3, windowSec: 600 };

type Failure = 401 | 403 | 409 | 429 | 500 | 502;

const fail = (c: Context<AppEnv>, status: Failure, error: string) => c.json({ error }, status);

function statusOf(err: AppError): Failure {
	switch (err.code) {
		case "CONFLICT":
			return 409;
		case "RATE_LIMITED":
			return 429;
		case "RUNTIME_ERROR":
			return 502;
		default:
			return 500;
	}
}

/**
 * `POST /api/platform/backup/download`: streams an age-encrypted `pg_dump` of the control-plane database
 * (encrypted to the organization's age recipient while it is produced, so no plaintext ever exists) as a file
 * download. Owners of the instance operator organization only (`platform:backup`; the dump holds every tenant's
 * rows, see `operator.ts`), POST so the app's Origin check applies, three downloads per owner
 * per ten minutes and one dump at a time. The attempt is audited before anything starts; a dump that fails or
 * grows past its size or time cap ends the response with an error instead of a complete-looking file.
 * `pg_dump` receives the database password in its environment only.
 */
export function mountPlatformRoutes(
	app: Hono<AppEnv>,
	deps: Deps,
	options: Pick<PlatformBackupDeps, "run" | "pathVar" | "maxBytes" | "timeoutMs"> = {},
): void {
	app.post("/api/platform/backup/download", async (c) => {
		const requestId = c.get("requestId");
		const ip = c.get("clientIp");
		const headers = new Headers(c.req.raw.headers);
		headers.set(CLIENT_IP_HEADER, ip);
		headers.set("x-request-id", requestId);
		const ctx = await createContext(deps, { requestId, ip, headers, resHeaders: new Headers() });
		if (!ctx.user) return fail(c, 401, "Sign in required");
		if (!ctx.org) return fail(c, 403, "No active organization");
		if (!ctx.perms.has("platform:backup")) {
			log.warn({ userId: ctx.user.id, orgId: ctx.org.orgId }, "platform backup download denied");
			return fail(c, 403, "Only owners can download a platform backup");
		}
		if (!holdsOperatorPermission(ctx, "platform:backup")) {
			log.warn(
				{ userId: ctx.user.id, orgId: ctx.org.orgId },
				"platform backup refused outside the operator organization",
			);
			return fail(c, 403, OPERATOR_REFUSAL);
		}
		const limit = deps.limiter.hit(`platform-backup:${ctx.user.id}`, USER_RULE);
		if (!limit.ok) {
			c.header("retry-after", String(limit.retryAfterSec));
			return fail(c, 429, `Too many backups. Try again in ${limit.retryAfterSec}s.`);
		}

		let release: (() => void) | undefined;
		try {
			// Refuse early, before anything is audited, when the tool is missing.
			await requirePgDump(options.pathVar);
			release = acquireDump();
			await audit.record(ctx, {
				action: "platform.backup_download",
				resourceType: "platform",
				metadata: { via: ctx.via },
			});
			const orgId = ctx.org.orgId;
			const dump = await startEncryptedDump({ ...deps, ...options }, orgId);
			const finish = release;
			dump.stream.once("close", finish);
			const name = backupFileName(orgId, new Date());
			return c.body(Readable.toWeb(dump.stream) as ReadableStream, 200, {
				"content-type": "application/octet-stream",
				"content-disposition": `attachment; filename="${name}"`,
				"x-content-type-options": "nosniff",
			});
		} catch (e) {
			release?.();
			if (e instanceof AppError) return fail(c, statusOf(e), e.message);
			log.error({ err: e, userId: ctx.user.id }, "platform backup download failed");
			return fail(c, 500, "The backup could not be created.");
		}
	});
}
