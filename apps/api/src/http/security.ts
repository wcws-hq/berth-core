import type { MiddlewareHandler } from "hono";
import { secureHeaders } from "hono/secure-headers";
import type { Config } from "../config";
import { BRANDING_ASSET_CSP, isBrandingAssetPath } from "../modules/branding/http";

/** Strict CSP: scripts only from our own origin, no inline script, no eval, no plugins, no framing. */
export function securityHeaders(config: Config): MiddlewareHandler {
	const host = new URL(config.baseUrl).host;
	const sockets = [`ws://${host}`, `wss://${host}`];
	const headers = secureHeaders({
		contentSecurityPolicy: {
			defaultSrc: ["'self'"],
			scriptSrc: ["'self'"],
			// Inline style attributes are needed by UI libraries; inline *script* stays blocked.
			styleSrc: ["'self'", "'unsafe-inline'"],
			imgSrc: ["'self'", "data:", "blob:"],
			fontSrc: ["'self'", "data:"],
			connectSrc: ["'self'", ...sockets],
			objectSrc: ["'none'"],
			baseUri: ["'self'"],
			// The GitHub App setup posts a manifest form to github.com (the only cross-origin form target).
			formAction: ["'self'", "https://github.com"],
			frameAncestors: ["'none'"],
			...(config.secureCookies ? { upgradeInsecureRequests: [] } : {}),
		},
		strictTransportSecurity: config.secureCookies ? "max-age=63072000; includeSubDomains" : false,
		xFrameOptions: "DENY",
		xContentTypeOptions: "nosniff",
		referrerPolicy: "no-referrer",
		crossOriginOpenerPolicy: "same-origin",
		crossOriginResourcePolicy: "same-origin",
		crossOriginEmbedderPolicy: false,
		permissionsPolicy: { camera: [], microphone: [], geolocation: [], payment: [] },
	});
	return async (c, next) => {
		await headers(c, next);
		// An uploaded image is served on its own origin's path, so it gets the tightest policy there is, whatever it contains.
		if (isBrandingAssetPath(new URL(c.req.url).pathname)) {
			c.res.headers.set("content-security-policy", BRANDING_ASSET_CSP);
		}
	};
}
