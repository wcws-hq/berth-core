import { sha256Hex } from "@wcws/crypto";
import { githubApp, gitProvider } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Deps } from "../../deps";
import type { AppEnv } from "../../http/request";
import { addressKey } from "../../rate-limit";
import { appWebhookSecretAad } from "../githubApp/token";
import { webhookSecretAad } from "../gitProvider/service";
import { getDeployEngine } from "./engine-port";
import { parseDelivery } from "./events";
import {
	EngineUnavailableError,
	finishDelivery,
	forgetDelivery,
	handleEvent,
	recordDelivery,
} from "./service";
import { verifyDelivery } from "./verify";

const log = getLogger("webhook");

/** Providers cap payloads far above what a push or pull request event needs from us. */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
const PROVIDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IP_RULE = { max: 300, windowSec: 60 };
const PROVIDER_RULE = { max: 120, windowSec: 60 };
/** Verified against when the provider id is unknown, so a miss costs the same as a bad signature. */
const DECOY_SECRET = "wcws-decoy-secret-never-matches";

/** Registered REST routes of this module; `webhook.test.ts` proves each one is mounted. */
export const WEBHOOK_ROUTES = [
	{ method: "POST", path: "/hooks/git/:providerId" },
	{ method: "POST", path: "/hooks/github-app/:githubAppId" },
] as const;

/** App lifecycle events carry no code to deploy; they are acknowledged and dropped. */
const APP_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
	"installation",
	"installation_repositories",
	"ping",
]);

class BodyTooLargeError extends Error {}

/** Read the raw bytes, stopping as soon as the cap is exceeded (a lying or absent Content-Length cannot bypass it). */
async function readCapped(req: Request, max: number): Promise<Buffer> {
	const declared = Number(req.headers.get("content-length") ?? "0");
	if (declared > max) throw new BodyTooLargeError();
	if (!req.body) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = req.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > max) {
			await reader.cancel();
			throw new BodyTooLargeError();
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

const unauthorized = (c: Context<AppEnv>) => c.json({ error: "Unauthorized" }, 401);

const EVENT_HEADERS = ["x-github-event", "x-gitlab-event", "x-gitea-event", "x-event-key"];
const eventNameOf = (headers: Headers): string =>
	EVENT_HEADERS.map((h) => headers.get(h)).find((v) => v !== null) ?? "";

const InstallationRef = z.object({
	installation: z.object({ id: z.union([z.number(), z.string()]) }),
});

/** The installation a GitHub App delivery belongs to, read from the already verified body. */
function installationIdOf(body: Buffer): string | null {
	try {
		const parsed = InstallationRef.safeParse(JSON.parse(body.toString("utf8")));
		return parsed.success ? String(parsed.data.installation.id) : null;
	} catch {
		return null;
	}
}

type DeliveryTarget = { id: string; organizationId: string; kind: string };

/** Everything after authenticity is settled: parse, record once, route to services, record the outcome. */
async function dispatch(
	c: Context<AppEnv>,
	deps: Deps,
	row: DeliveryTarget,
	body: Buffer,
): Promise<Response> {
	const raw = body.toString("utf8");
	const parsed = parseDelivery(row.kind, c.req.raw.headers, raw);
	if (!parsed.ok) return c.json({ error: "Invalid payload" }, 400);

	const provider = { id: row.id, organizationId: row.organizationId, kind: row.kind };
	const { deliveryId, event } = parsed;
	const fresh = await recordDelivery(deps.db, provider, {
		deliveryId,
		event: event.kind === "ignored" ? `ignored:${event.reason}` : event.kind,
		// The event name travels in a header on some providers; two events can share one body.
		payloadHash: sha256Hex(`${eventNameOf(c.req.raw.headers)}\n${raw}`),
	});
	if (!fresh) return c.json({ status: "duplicate" }, 200);

	try {
		const outcome = await handleEvent(deps.db, getDeployEngine(), provider, deliveryId, event);
		await finishDelivery(deps.db, provider, deliveryId, outcome);
		return c.json({ status: outcome.status, triggered: outcome.triggered }, 200);
	} catch (err) {
		if (err instanceof EngineUnavailableError) {
			await forgetDelivery(deps.db, provider, deliveryId);
			log.error(
				{ gitProviderId: row.id },
				"webhook received before the deploy engine was available",
			);
			return c.json({ error: "Service unavailable" }, 503);
		}
		log.error({ err, gitProviderId: row.id, deliveryId }, "webhook handling failed");
		await finishDelivery(deps.db, provider, deliveryId, {
			status: "failed",
			triggered: 0,
			error: "internal error",
		});
		return c.json({ error: "Internal server error" }, 500);
	}
}

export function mountWebhookRoutes(app: Hono<AppEnv>, deps: Deps): void {
	app.post("/hooks/git/:providerId", async (c) => {
		const ip = c.get("clientIp");
		if (!deps.limiter.hit(`hook:ip:${addressKey(ip)}`, IP_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}

		let body: Buffer;
		try {
			body = await readCapped(c.req.raw, MAX_WEBHOOK_BYTES);
		} catch (e) {
			if (e instanceof BodyTooLargeError) return c.json({ error: "Request body too large" }, 413);
			throw e;
		}

		const providerId = c.req.param("providerId");
		const row = PROVIDER_ID_RE.test(providerId)
			? (
					await deps.db
						.select({
							id: gitProvider.id,
							organizationId: gitProvider.organizationId,
							kind: gitProvider.kind,
							webhookSecret: gitProvider.webhookSecret,
						})
						.from(gitProvider)
						.where(eq(gitProvider.id, providerId))
						.limit(1)
				)[0]
			: undefined;
		if (!row) {
			verifyDelivery("github", DECOY_SECRET, c.req.raw.headers, body);
			return unauthorized(c);
		}

		let secret: string;
		try {
			secret = deps.keyring.decrypt(row.webhookSecret, webhookSecretAad(row.id));
		} catch (err) {
			log.error({ err, gitProviderId: row.id }, "webhook secret decryption failed");
			return c.json({ error: "Internal server error" }, 500);
		}
		if (!verifyDelivery(row.kind, secret, c.req.raw.headers, body)) {
			log.warn({ gitProviderId: row.id, ip }, "webhook rejected: bad or missing signature");
			return unauthorized(c);
		}
		if (!deps.limiter.hit(`hook:provider:${row.id}`, PROVIDER_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}

		return dispatch(c, deps, row, body);
	});

	app.post("/hooks/github-app/:githubAppId", async (c) => {
		const ip = c.get("clientIp");
		if (!deps.limiter.hit(`hook:ip:${addressKey(ip)}`, IP_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}

		let body: Buffer;
		try {
			body = await readCapped(c.req.raw, MAX_WEBHOOK_BYTES);
		} catch (e) {
			if (e instanceof BodyTooLargeError) return c.json({ error: "Request body too large" }, 413);
			throw e;
		}

		const appId = c.req.param("githubAppId");
		const appRow = PROVIDER_ID_RE.test(appId)
			? (
					await deps.db
						.select({ id: githubApp.id, webhookSecret: githubApp.webhookSecret })
						.from(githubApp)
						.where(eq(githubApp.id, appId))
						.limit(1)
				)[0]
			: undefined;
		if (!appRow) {
			verifyDelivery("github", DECOY_SECRET, c.req.raw.headers, body);
			return unauthorized(c);
		}

		let secret: string;
		try {
			secret = deps.keyring.decrypt(appRow.webhookSecret, appWebhookSecretAad(appRow.id));
		} catch (err) {
			log.error({ err, githubAppId: appRow.id }, "github app webhook secret decryption failed");
			return c.json({ error: "Internal server error" }, 500);
		}
		if (!verifyDelivery("github", secret, c.req.raw.headers, body)) {
			log.warn(
				{ githubAppId: appRow.id, ip },
				"github app webhook rejected: bad or missing signature",
			);
			return unauthorized(c);
		}
		if (!deps.limiter.hit(`hook:app:${appRow.id}`, PROVIDER_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}

		// Lifecycle events can arrive before Berth has seen the installation, and carry nothing to deploy.
		const eventName = c.req.raw.headers.get("x-github-event") ?? "";
		const ignored = () => c.json({ status: "ignored" }, 202);
		if (APP_LIFECYCLE_EVENTS.has(eventName)) return ignored();
		const installationId = installationIdOf(body);
		if (!installationId) return ignored();

		const row = (
			await deps.db
				.select({
					id: gitProvider.id,
					organizationId: gitProvider.organizationId,
					kind: gitProvider.kind,
				})
				.from(gitProvider)
				.where(
					and(
						eq(gitProvider.githubAppId, appRow.id),
						eq(gitProvider.installationId, installationId),
					),
				)
				.limit(1)
		)[0];
		// Same answer as any other ignored delivery, so a signed sender learns nothing about which installations exist.
		if (!row) return ignored();
		return dispatch(c, deps, row, body);
	});
}
