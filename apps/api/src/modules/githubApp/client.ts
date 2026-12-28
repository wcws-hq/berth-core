import { AppError } from "@wcws/shared";
import { z } from "zod";
import { outboundFetch, type SafeResponse } from "../../safe-fetch";

/** The only host this module talks to. GitHub Enterprise Server is not supported yet. */
const API_ROOT = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 10_000;

const HEADERS = {
	accept: "application/vnd.github+json",
	"x-github-api-version": "2022-11-28",
	"user-agent": "wcws-control",
} as const;

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;
const CODE_RE = /^[A-Za-z0-9_-]{1,128}$/;

const ManifestConversion = z.object({
	id: z.number().int().positive(),
	slug: z.string().regex(SLUG_RE),
	name: z.string().min(1).max(200),
	client_id: z.string().min(1).max(200),
	client_secret: z.string().min(1).max(500),
	webhook_secret: z.string().min(1).max(500),
	pem: z.string().min(1).max(10_000),
	html_url: z
		.string()
		.max(500)
		.refine((v) => v.startsWith("https://github.com/"), "unexpected app address"),
});
export type ConvertedApp = z.infer<typeof ManifestConversion>;

const InstallationInfo = z.object({
	id: z.number().int().positive(),
	app_id: z.number().int().positive(),
	account: z
		.object({ login: z.string().min(1).max(200), type: z.string().max(50).optional() })
		.nullable(),
	suspended_at: z.string().nullable().optional(),
});
export type InstallationInfo = z.infer<typeof InstallationInfo>;

const AccessToken = z.object({ token: z.string().min(1).max(500), expires_at: z.string() });

function parse<T>(res: SafeResponse, schema: z.ZodType<T>): T {
	let raw: unknown;
	try {
		raw = JSON.parse(res.body);
	} catch {
		throw new AppError("BAD_REQUEST", "GitHub sent an unreadable response.");
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) throw new AppError("BAD_REQUEST", "GitHub sent an unexpected response.");
	return parsed.data;
}

function check(res: SafeResponse, what: string): void {
	if (res.status === 404) throw new AppError("NOT_FOUND", `GitHub does not know this ${what}.`);
	if (res.status === 401 || res.status === 403) {
		throw new AppError("BAD_REQUEST", `GitHub refused the request for this ${what}.`);
	}
	if (res.status < 200 || res.status >= 300) {
		throw new AppError("BAD_REQUEST", `GitHub answered HTTP ${res.status}.`);
	}
}

/** Exchange the one-time manifest `code` for the new app's credentials. */
export async function convertManifestCode(code: string): Promise<ConvertedApp> {
	if (!CODE_RE.test(code)) throw new AppError("BAD_REQUEST", "The manifest code is not valid.");
	const res = await outboundFetch({
		url: new URL(`${API_ROOT}/app-manifests/${code}/conversions`),
		method: "POST",
		headers: HEADERS,
		timeoutMs: REQUEST_TIMEOUT_MS,
	});
	check(res, "manifest code");
	return parse(res, ManifestConversion);
}

/** The installation as GitHub sees it; the app JWT proves it belongs to this app. */
export async function fetchInstallation(
	jwt: string,
	installationId: string,
): Promise<InstallationInfo> {
	const res = await outboundFetch({
		url: new URL(`${API_ROOT}/app/installations/${installationId}`),
		headers: { ...HEADERS, authorization: `Bearer ${jwt}` },
		timeoutMs: REQUEST_TIMEOUT_MS,
	});
	check(res, "installation");
	return parse(res, InstallationInfo);
}

export async function createInstallationToken(
	jwt: string,
	installationId: string,
): Promise<{ token: string; expiresAtMs: number }> {
	const res = await outboundFetch({
		url: new URL(`${API_ROOT}/app/installations/${installationId}/access_tokens`),
		method: "POST",
		headers: { ...HEADERS, authorization: `Bearer ${jwt}` },
		timeoutMs: REQUEST_TIMEOUT_MS,
	});
	check(res, "installation");
	const body = parse(res, AccessToken);
	const expiresAtMs = Date.parse(body.expires_at);
	if (!Number.isFinite(expiresAtMs)) {
		throw new AppError("BAD_REQUEST", "GitHub sent an unexpected response.");
	}
	return { token: body.token, expiresAtMs };
}
