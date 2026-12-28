import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { Readable } from "node:stream";
import type { MiddlewareHandler } from "hono";

const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json",
};

/** Paths owned by the API; they never fall back to the SPA. */
const API_PREFIXES = ["/api/", "/hooks/", "/ws/", "/agent/", "/healthz", "/readyz"];

function send(file: string, cache: string): Response {
	return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, {
		status: 200,
		headers: {
			"content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
			"content-length": String(statSync(file).size),
			"cache-control": cache,
		},
	});
}

/**
 * Serves the built web app with SPA fallback. Does nothing when `root` does not exist (API-only
 * development). Hashed assets under /assets are immutable; everything else revalidates.
 */
export function staticSite(root: string): MiddlewareHandler {
	return async (c, next) => {
		if ((c.req.method !== "GET" && c.req.method !== "HEAD") || !existsSync(root)) return next();
		let path: string;
		try {
			path = decodeURIComponent(new URL(c.req.url).pathname);
		} catch {
			return c.text("Bad request", 400);
		}
		if (path.includes("\0")) return c.text("Bad request", 400);
		if (API_PREFIXES.some((p) => path === p.replace(/\/$/, "") || path.startsWith(p)))
			return next();

		const candidate = normalize(join(root, path));
		const inside = candidate === root || candidate.startsWith(root + sep);
		if (inside && existsSync(candidate) && statSync(candidate).isFile()) {
			const immutable = path.startsWith("/assets/");
			return send(candidate, immutable ? "public, max-age=31536000, immutable" : "no-cache");
		}
		if (extname(path) === "") {
			const index = join(root, "index.html");
			if (existsSync(index)) return send(index, "no-cache");
		}
		return next();
	};
}
