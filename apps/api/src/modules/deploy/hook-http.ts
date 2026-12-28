import { appendAudit } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import type { Hono } from "hono";
import type { Deps } from "../../deps";
import type { AppEnv } from "../../http/request";
import { addressKey } from "../../rate-limit";
import { getDeployEngine } from "./engine";
import { HOOK_TOKEN_RE, verifyDeployHook } from "./hook";

const log = getLogger("deploy.hook");

const SERVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Per caller address, counted before anything is looked up, so guessing tokens is throttled. */
const IP_RULE = { max: 60, windowSec: 60 };
/** Per service, counted only for a valid token, so a stranger cannot use it to lock the real caller out. */
const SERVICE_RULE = { max: 30, windowSec: 60 };

/** Registered REST routes of the deploy hook; the route reachability test proves each one is mounted. */
export const DEPLOY_HOOK_ROUTES = [
	{ method: "POST", path: "/hooks/deploy/:serviceId/:token" },
] as const;

/**
 * `POST /hooks/deploy/<serviceId>/<token>` queues a deployment of the service's current spec, so any tool that can
 * run `curl -X POST` can deploy. The body is ignored; `?noCache=1` rebuilds without the layer cache. An unknown
 * service and a wrong token get the same 404, so the route tells nothing about which services exist.
 */
export function mountDeployHookRoutes(app: Hono<AppEnv>, deps: Deps): void {
	app.post("/hooks/deploy/:serviceId/:token", async (c) => {
		const notFound = () => c.json({ error: "Not found" }, 404);
		if (!deps.limiter.hit(`hook:deploy:ip:${addressKey(c.get("clientIp"))}`, IP_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}

		const serviceId = c.req.param("serviceId");
		const token = c.req.param("token");
		if (!SERVICE_ID_RE.test(serviceId) || !HOOK_TOKEN_RE.test(token)) return notFound();
		if (!(await verifyDeployHook(deps.db, serviceId, token))) return notFound();
		if (!deps.limiter.hit(`hook:deploy:service:${serviceId}`, SERVICE_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}

		const noCache = ["1", "true"].includes(c.req.query("noCache") ?? "");
		try {
			const queued = await getDeployEngine().queue(
				{
					serviceId,
					trigger: { kind: "webhook", userId: null, commit: null },
					note: "Deploy hook",
					...(noCache ? { noCache: true } : {}),
				},
				(tx, q) =>
					appendAudit(tx, {
						organizationId: q.organizationId,
						actorType: "system",
						action: "webhook.deploy",
						resourceType: "service",
						resourceId: q.serviceId,
						resourceName: q.serviceName,
						metadata: {
							trigger: "webhook",
							source: "deploy-hook",
							deploymentId: q.deploymentId,
							revision: q.revisionNumber,
							...(noCache ? { noCache: true } : {}),
						},
						ip: c.get("clientIp"),
						requestId: c.get("requestId"),
					}).then(() => undefined),
			);
			return c.json({ deploymentId: queued.deploymentId }, 202);
		} catch (err) {
			log.error({ err, serviceId }, "deploy hook could not queue a deployment");
			return c.json({ error: "Internal server error" }, 500);
		}
	});
}
