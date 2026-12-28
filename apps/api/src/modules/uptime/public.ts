import { createHash } from "node:crypto";
import { statusPage } from "@wcws/db";
import { StatusSlugSchema } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import type { Deps } from "../../deps";
import type { AppEnv } from "../../http/request";
import { publicBranding } from "../branding/service";
import { buildStatusView, type PublicStatusView, toAtomFeed, toJsonFeed } from "./status-view";

/** How long a built page is reused. A change shows up within this long (at once on the instance that made it). */
const STATUS_CACHE_TTL_MS = 15_000;
/** Distinct slugs kept, hits and misses alike, so guessing addresses cannot grow memory. */
const CACHE_MAX_ENTRIES = 500;
const BROWSER_MAX_AGE_SEC = 30;

type Entry = {
	view: PublicStatusView & { branding: NonNullable<PublicStatusView["branding"]> };
	json: string;
	etag: string;
	atom?: string;
	feedJson?: string;
};

const cache = new Map<string, { at: number; entry: Entry | null }>();
const building = new Map<string, Promise<Entry | null>>();

/** Forget what was built for a slug (or everything): called when a page is edited, published, unpublished or deleted. */
export function dropStatusCache(slug?: string): void {
	if (slug === undefined) cache.clear();
	else cache.delete(slug);
}

async function build(deps: Deps, slug: string): Promise<Entry | null> {
	const row = (
		await deps.db
			.select()
			.from(statusPage)
			.where(and(eq(statusPage.slug, slug), eq(statusPage.published, true)))
			.limit(1)
	)[0];
	if (!row) return null;
	const view = await buildStatusView(deps.db, slug, row, Date.now());
	const brand = await publicBranding(deps.db);
	const full = {
		...view,
		branding: {
			productName: brand.productName,
			accentColor: brand.accentColor,
			logoUrl: brand.logoUrl,
			hidePoweredBy: brand.hidePoweredBy,
		},
	};
	const json = JSON.stringify(full);
	return {
		view: full,
		json,
		etag: `"${createHash("sha256").update(json).digest("hex").slice(0, 20)}"`,
	};
}

async function load(deps: Deps, slug: string): Promise<Entry | null> {
	const hit = cache.get(slug);
	if (hit && Date.now() - hit.at < STATUS_CACHE_TTL_MS) return hit.entry;
	const pending = building.get(slug);
	if (pending) return pending;
	const work = build(deps, slug)
		.then((entry) => {
			if (cache.size >= CACHE_MAX_ENTRIES) {
				const oldest = cache.keys().next().value;
				if (oldest !== undefined) cache.delete(oldest);
			}
			cache.set(slug, { at: Date.now(), entry });
			return entry;
		})
		.finally(() => building.delete(slug));
	building.set(slug, work);
	return work;
}

const baseHeaders = {
	"cache-control": `public, max-age=${BROWSER_MAX_AGE_SEC}, stale-while-revalidate=${BROWSER_MAX_AGE_SEC}`,
	"x-content-type-options": "nosniff",
	// Anyone may read these, from any page: they are public data and carry no credentials.
	"access-control-allow-origin": "*",
};

const notFound = () =>
	new Response(JSON.stringify({ error: "Not found" }), {
		status: 404,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});

/**
 * The public side of status pages: `GET /api/status/<slug>` (the data the page at `/status/<slug>` renders) and the
 * feeds `/status/<slug>/feed.json` and `/status/<slug>/feed.atom`. No session, no cookies. An unpublished page, an
 * unknown address and an invalid one answer identically. Rate limited per IP by the route limits in `app.ts`.
 */
export function mountStatusRoutes(app: Hono<AppEnv>, deps: Deps): void {
	const entryFor = async (raw: string): Promise<Entry | null> => {
		const slug = StatusSlugSchema.safeParse(raw);
		return slug.success ? load(deps, slug.data) : null;
	};
	const respond = (
		ifNoneMatch: string | undefined,
		etag: string,
		body: string,
		contentType: string,
	): Response => {
		const headers = { ...baseHeaders, etag, "content-type": contentType };
		if (ifNoneMatch === etag) return new Response(null, { status: 304, headers });
		return new Response(body, { status: 200, headers });
	};

	app.get("/api/status/:slug", async (c) => {
		const entry = await entryFor(c.req.param("slug"));
		if (!entry) return notFound();
		return respond(
			c.req.header("if-none-match"),
			entry.etag,
			entry.json,
			"application/json; charset=utf-8",
		);
	});

	const feedUrls = (slug: string, ext: string) => {
		const base = deps.config.baseUrl.replace(/\/+$/, "");
		return { page: `${base}/status/${slug}`, feed: `${base}/status/${slug}/feed.${ext}` };
	};

	app.get("/status/:slug/feed.json", async (c) => {
		const slug = c.req.param("slug");
		const entry = await entryFor(slug);
		if (!entry) return notFound();
		const urls = feedUrls(slug, "json");
		entry.feedJson ??= toJsonFeed(entry.view, urls.page, urls.feed);
		const etag = `"${createHash("sha256").update(entry.feedJson).digest("hex").slice(0, 20)}"`;
		return respond(
			c.req.header("if-none-match"),
			etag,
			entry.feedJson,
			"application/feed+json; charset=utf-8",
		);
	});

	app.get("/status/:slug/feed.atom", async (c) => {
		const slug = c.req.param("slug");
		const entry = await entryFor(slug);
		if (!entry) return notFound();
		const urls = feedUrls(slug, "atom");
		entry.atom ??= toAtomFeed(entry.view, urls.page, urls.feed);
		const etag = `"${createHash("sha256").update(entry.atom).digest("hex").slice(0, 20)}"`;
		return respond(
			c.req.header("if-none-match"),
			etag,
			entry.atom,
			"application/atom+xml; charset=utf-8",
		);
	});
}
