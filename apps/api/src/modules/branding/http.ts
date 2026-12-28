import { brandingAsset } from "@wcws/db";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import type { Deps } from "../../deps";
import type { AppEnv } from "../../http/request";
import { BRANDING_ASSET_PATH, isAssetKind } from "./service";

/** Nothing but the image itself: no script, no styles, no framing, no network, whatever the file turns out to contain. */
export const BRANDING_ASSET_CSP = "default-src 'none'; img-src 'self'; sandbox";

export const isBrandingAssetPath = (path: string): boolean =>
	path.startsWith(`${BRANDING_ASSET_PATH}/`);

/**
 * `GET /api/branding/logo` and `/api/branding/favicon`, public (the sign-in page uses them). The content type comes from
 * the row, which only ever holds a type the validator decided on, never from the request. `?v=` carries the content hash:
 * a response for the current hash is cached for a year, anything else revalidates.
 */
export function mountBrandingRoutes(app: Hono<AppEnv>, deps: Deps): void {
	app.get(`${BRANDING_ASSET_PATH}/:kind`, async (c) => {
		const kind = c.req.param("kind");
		if (!isAssetKind(kind)) return c.json({ error: "Not found" }, 404);
		const row = (
			await deps.db.select().from(brandingAsset).where(eq(brandingAsset.kind, kind)).limit(1)
		)[0];
		if (!row) return c.json({ error: "Not found" }, 404);
		const etag = `"${row.sha256}"`;
		const versioned = c.req.query("v") === row.sha256.slice(0, 16);
		const headers = {
			etag,
			"cache-control": versioned ? "public, max-age=31536000, immutable" : "no-cache",
			"x-content-type-options": "nosniff",
			"content-security-policy": BRANDING_ASSET_CSP,
			"content-disposition": "inline",
		};
		if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
		return new Response(new Uint8Array(row.bytes), {
			status: 200,
			headers: {
				...headers,
				"content-type": row.contentType,
				"content-length": String(row.bytes.length),
			},
		});
	});
}
