import type { Context, Hono } from "hono";
import type { Deps } from "../../deps";
import type { AppEnv } from "../../http/request";
import { DUMP_UPLOAD_SCRIPT } from "./dump-script";
import { appendPart, completeDump, type DumpRow, dumpForToken } from "./dump-store";

/** Where dumps are uploaded. The body cap of ordinary API routes does not apply below this prefix. */
export const DUMP_UPLOAD_PREFIX = "/api/database-dumps";

/** Registered REST routes of the dump upload; `dump-upload.test.ts` proves each one is mounted. */
export const DUMP_ROUTES = [
	{ method: "GET", path: `${DUMP_UPLOAD_PREFIX}/upload.sh` },
	{ method: "PUT", path: `${DUMP_UPLOAD_PREFIX}/:id` },
	{ method: "POST", path: `${DUMP_UPLOAD_PREFIX}/:id/complete` },
] as const;

const TOKEN_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;
const OFFSET_RE = /^\d{1,12}$/;

/** The dump the request's token opens, or null. Every refusal looks the same to the caller. */
async function authorize(c: Context<AppEnv>, deps: Deps): Promise<DumpRow | null> {
	const token = TOKEN_RE.exec(c.req.header("authorization") ?? "")?.[1];
	if (!token) return null;
	return dumpForToken(deps.db, c.req.param("id") ?? "", token);
}

/**
 * The upload side of "import from a dump file". A dump is opened from the dashboard (`database.importDumpCreate`),
 * which returns a token that can do exactly one thing: add parts to that dump and end it. These routes take that
 * token and nothing else, so the same requests work from the browser and from `curl` on the old server, where
 * nobody is signed in. An unknown dump, a wrong token and an expired one all answer 401 alike.
 *
 *  - `PUT <prefix>/<dumpId>?offset=<n>`: the body is appended at `offset`, which must be where the stored bytes
 *    end. Answers `{ received }`; a refusal carries `received` too, so an uploader can find its place again.
 *  - `POST <prefix>/<dumpId>/complete`: checks the file and makes it available for an import. Safe to repeat.
 *  - `GET <prefix>/upload.sh`: the script that does both from a pipe.
 */
export function mountDumpRoutes(app: Hono<AppEnv>, deps: Deps): void {
	const unauthorized = (c: Context<AppEnv>) =>
		c.json({ error: "This upload link is not valid, or it has expired." }, 401);

	app.get(`${DUMP_UPLOAD_PREFIX}/upload.sh`, (c) =>
		c.body(DUMP_UPLOAD_SCRIPT, 200, { "content-type": "text/x-shellscript; charset=utf-8" }),
	);

	app.put(`${DUMP_UPLOAD_PREFIX}/:id`, async (c) => {
		const row = await authorize(c, deps);
		if (!row) return unauthorized(c);
		const offset = c.req.query("offset") ?? "";
		if (!OFFSET_RE.test(offset)) {
			return c.json({ error: "Give the offset of this part.", received: row.sizeBytes }, 400);
		}
		const declaredHeader = c.req.header("content-length");
		const declared = declaredHeader === undefined ? null : Number(declaredHeader);
		if (declared !== null && (!Number.isInteger(declared) || declared < 0)) {
			return c.json(
				{ error: "The Content-Length header is not valid.", received: row.sizeBytes },
				400,
			);
		}
		const body = c.req.raw.body;
		if (!body || declared === 0) {
			return c.json(
				{ error: "The request has no data in its body.", received: row.sizeBytes },
				400,
			);
		}
		const result = await appendPart(deps.db, deps.config, row, Number(offset), body, declared);
		if (result.ok) return c.json({ received: result.received });
		return c.json({ error: result.error, received: result.received }, result.status);
	});

	app.post(`${DUMP_UPLOAD_PREFIX}/:id/complete`, async (c) => {
		const row = await authorize(c, deps);
		if (!row) return unauthorized(c);
		const result = await completeDump(deps.db, deps.config, row);
		if (!result.ok) return c.json({ error: result.error }, result.status);
		return c.json({ sizeBytes: result.sizeBytes, sha256: result.sha256, format: result.format });
	});
}
