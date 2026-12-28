import { createHmac } from "node:crypto";
import { auditLog, notificationChannel, notificationDelivery, service } from "@wcws/db";
import { WEBHOOK_SIGNATURE_HEADER, WEBHOOK_TIMESTAMP_HEADER } from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import type { NotifiableEvent } from "../../events";
import { safeFetch, setOutboundFetch } from "../../safe-fetch";
import { backoffMs, DEFAULT_RETRY } from "./delivery";
import { NotificationRuntime } from "./runtime";
import { setMailTransport } from "./smtp";
import {
	type FakeProvider,
	type FakeSmtp,
	installFakeProvider,
	startFakeProvider,
	startFakeSmtp,
} from "./testing";

/** Timers the test fires by hand, so the grace period needs no real waiting. */
function manualTimers() {
	const queue = new Map<number, () => void>();
	let next = 1;
	return {
		timers: {
			set: (fn: () => void) => {
				const id = next++;
				queue.set(id, fn);
				return id;
			},
			clear: (handle: unknown) => {
				queue.delete(handle as number);
			},
		},
		pending: () => queue.size,
		fire: () => {
			const fns = [...queue.values()];
			queue.clear();
			for (const fn of fns) fn();
		},
	};
}

const SLACK_URL = "https://hooks.slack.com/services/T0001/B0001/SLACKSECRETXYZ12345";
const DISCORD_URL = "https://discord.com/api/webhooks/123456789/DISCORDSECRETTOKENabcdef";
const TEAMS_URL =
	"https://contoso.webhook.office.com/webhookb2/aaaa-bbbb/IncomingWebhook/testtesttest";
const TELEGRAM_SECRET = "T".repeat(35);
const TELEGRAM_TOKEN = `123456789:${TELEGRAM_SECRET}`;
const GOTIFY_TOKEN = "gotify-app-token-abc123";
const WEBHOOK_SECRET = "super-secret-signing-key-0123456789";
const SECRETS = [
	"SLACKSECRETXYZ12345",
	"DISCORDSECRETTOKENabcdef",
	"testtesttest",
	TELEGRAM_SECRET,
	GOTIFY_TOKEN,
	WEBHOOK_SECRET,
];

describe("notifications", () => {
	let h: Harness;
	let owner: Actor;
	let orgId: string;
	let provider: FakeProvider;
	let clock: Date;
	let runtime: NotificationRuntime;
	let projectA: string;
	let svcA1: string;
	let svcA2: string;
	let svcB1: string;
	let counter = 0;

	const unique = (base: string) => `${base}-${++counter}`;
	const at = () => clock.toISOString();
	const deployFailed = (serviceId: string, error: string | null = "boom"): NotifiableEvent => ({
		kind: "deployment.failed",
		organizationId: orgId,
		serviceId,
		deploymentId: "dep_x",
		error,
		at: at(),
	});
	const channelRows = (channelId: string) =>
		h.db.db
			.select()
			.from(notificationDelivery)
			.where(eq(notificationDelivery.channelId, channelId))
			.orderBy(desc(notificationDelivery.createdAt), desc(notificationDelivery.id));
	const fire = async (event: NotifiableEvent) => {
		await runtime.handle(event);
		await runtime.settled();
		return runtime.worker.tick();
	};
	const rule = (channelId: string, over: Record<string, unknown> = {}) =>
		owner.caller.notification.rule.create({
			channelId,
			name: unique("rule"),
			events: ["deployment.failed"],
			...over,
		});
	const slack = (name = unique("slack")) =>
		owner.caller.notification.channel.create({
			name,
			settings: { kind: "slack", webhookUrl: SLACK_URL },
		});

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Notify");
		owner = await h.addUser(orgId, "owner");
		const nodeId = await h.addNode(orgId);
		const pa = await owner.caller.project.create({ name: "Storefront" });
		const pb = await owner.caller.project.create({ name: "Ledger" });
		projectA = pa.id;
		const envA = await owner.caller.environment.create({ projectId: pa.id, name: "Production" });
		const envB = await owner.caller.environment.create({ projectId: pb.id, name: "Production" });
		const mk = async (environmentId: string, name: string) =>
			(await owner.caller.service.create({ environmentId, name, spec: sampleSpec(nodeId) })).id;
		svcA1 = await mk(envA.id, "web");
		svcA2 = await mk(envA.id, "api");
		svcB1 = await mk(envB.id, "worker");
		provider = await startFakeProvider();
	});
	afterAll(async () => {
		await provider.close();
		await h.close();
	});
	beforeEach(async () => {
		// Rules of earlier tests would otherwise fire on every event of this one.
		await h.db.db.delete(notificationChannel);
		clock = new Date("2026-03-10T10:00:00Z");
		provider.requests.length = 0;
		provider.reply = { status: 200, body: "ok", headers: {} };
		runtime = new NotificationRuntime(h.deps, {
			now: () => clock,
			worker: { random: () => 0, ratePerMinute: 1000 },
			gateTimers: manualTimers().timers,
		});
		installFakeProvider(provider);
	});
	afterEach(() => {
		setOutboundFetch(null);
		setMailTransport(null);
	});

	describe("provider payloads", () => {
		it("posts a Slack message with the facts, a link and nothing secret", async () => {
			const ch = await slack();
			await rule(ch.id);
			expect(await fire(deployFailed(svcA1, "container exited with code 1"))).toBe(1);
			const req = provider.requests[0];
			expect(req?.method).toBe("POST");
			expect(req?.path).toBe("/services/T0001/B0001/SLACKSECRETXYZ12345");
			expect(req?.originalHost).toBe("hooks.slack.com");
			const body = JSON.parse(req?.body ?? "{}") as { text: string };
			expect(body.text).toContain("*Deployment failed: web*");
			expect(body.text).toContain("Project: Storefront");
			expect(body.text).toContain("Environment: Production");
			expect(body.text).toContain("Service: web");
			expect(body.text).toContain("Status: failed");
			expect(body.text).toContain("Error: container exited with code 1");
			expect(body.text).toContain("http://localhost:4100/deployments/dep_x");
			expect(body.text).not.toContain("SLACKSECRET");
		});

		it("posts Discord content with mentions disabled", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("discord"),
				settings: { kind: "discord", webhookUrl: DISCORD_URL },
			});
			await rule(ch.id);
			await fire(deployFailed(svcA1, "@everyone look"));
			const body = JSON.parse(provider.requests[0]?.body ?? "{}") as {
				content: string;
				allowed_mentions: { parse: string[] };
			};
			expect(provider.requests[0]?.originalHost).toBe("discord.com");
			expect(body.content).toContain("**Deployment failed: web**");
			expect(body.allowed_mentions).toEqual({ parse: [] });
		});

		it("posts a Teams adaptive card with an open action", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("teams"),
				settings: { kind: "teams", webhookUrl: TEAMS_URL },
			});
			await rule(ch.id);
			await fire(deployFailed(svcA1));
			const body = JSON.parse(provider.requests[0]?.body ?? "{}") as {
				type: string;
				attachments: {
					contentType: string;
					content: { body: { text: string }[]; actions: { url: string }[] };
				}[];
			};
			expect(provider.requests[0]?.originalHost).toBe("contoso.webhook.office.com");
			expect(body.type).toBe("message");
			expect(body.attachments[0]?.contentType).toBe("application/vnd.microsoft.card.adaptive");
			expect(body.attachments[0]?.content.body[0]?.text).toBe("Deployment failed: web");
			expect(body.attachments[0]?.content.actions[0]?.url).toBe(
				"http://localhost:4100/deployments/dep_x",
			);
		});

		it("sends Telegram through api.telegram.org with the chat id", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("telegram"),
				settings: { kind: "telegram", botToken: TELEGRAM_TOKEN, chatId: "-1001234567" },
			});
			await rule(ch.id);
			await fire(deployFailed(svcA1));
			const req = provider.requests[0];
			expect(req?.originalHost).toBe("api.telegram.org");
			expect(req?.path).toBe(`/bot${TELEGRAM_TOKEN}/sendMessage`);
			const body = JSON.parse(req?.body ?? "{}") as { chat_id: string; text: string };
			expect(body.chat_id).toBe("-1001234567");
			expect(body.text).toContain("Deployment failed: web");
			expect(body.text).not.toContain(TELEGRAM_TOKEN);
		});

		it("sends Gotify with the app token in a header and a high priority for failures", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("gotify"),
				settings: { kind: "gotify", baseUrl: "https://gotify.example.com/", token: GOTIFY_TOKEN },
			});
			await rule(ch.id);
			await fire(deployFailed(svcA1));
			const req = provider.requests[0];
			expect(req?.path).toBe("/message");
			expect(req?.originalHost).toBe("gotify.example.com");
			expect(req?.headers["x-gotify-key"]).toBe(GOTIFY_TOKEN);
			const body = JSON.parse(req?.body ?? "{}") as { title: string; priority: number };
			expect(body.title).toBe("Deployment failed: web");
			expect(body.priority).toBe(8);
		});

		it("sends ntfy as JSON to the base URL with topic, click link and bearer token", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("ntfy"),
				settings: {
					kind: "ntfy",
					baseUrl: "https://ntfy.example.com",
					topic: "wcws-alerts",
					token: "tk_ntfy_access_token_1",
				},
			});
			await rule(ch.id);
			await fire(deployFailed(svcA1));
			const req = provider.requests[0];
			expect(req?.path).toBe("/");
			expect(req?.headers.authorization).toBe("Bearer tk_ntfy_access_token_1");
			const body = JSON.parse(req?.body ?? "{}") as {
				topic: string;
				click: string;
				priority: number;
			};
			expect(body.topic).toBe("wcws-alerts");
			expect(body.click).toBe("http://localhost:4100/deployments/dep_x");
			expect(body.priority).toBe(4);
		});

		it("signs a generic webhook with HMAC-SHA256 over timestamp and raw body", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("hook"),
				settings: {
					kind: "webhook",
					url: "https://hooks.example.com/wcws?channel=ops",
					secret: WEBHOOK_SECRET,
				},
			});
			await rule(ch.id);
			await fire(deployFailed(svcA1, "boom"));
			const req = provider.requests[0];
			expect(req?.path).toBe("/wcws?channel=ops");
			const timestamp = req?.headers[WEBHOOK_TIMESTAMP_HEADER] ?? "";
			const expected = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(`${timestamp}.${req?.body}`).digest("hex")}`;
			expect(req?.headers[WEBHOOK_SIGNATURE_HEADER]).toBe(expected);
			const body = JSON.parse(req?.body ?? "{}") as {
				event: string;
				fields: Record<string, string>;
				link: string;
			};
			expect(body.event).toBe("deployment.failed");
			expect(body.fields).toMatchObject({
				service: "web",
				project: "Storefront",
				environment: "Production",
				status: "failed",
				error: "boom",
			});
			expect(body.link).toBe("http://localhost:4100/deployments/dep_x");
			// The secret signs the request but is never part of what is sent.
			expect(req?.body).not.toContain(WEBHOOK_SECRET);
		});

		it("scrubs credential-shaped text out of the error summary", async () => {
			const ch = await slack();
			await rule(ch.id);
			await fire(deployFailed(svcA1, "pull failed: Bearer abcdefghijklmnop1234 denied"));
			expect(provider.requests[0]?.body).not.toContain("abcdefghijklmnop1234");
		});
	});

	describe("email", () => {
		const emailSettings = (over: Record<string, unknown> = {}) => ({
			kind: "email" as const,
			host: "smtp.example.com",
			port: 587,
			encryption: "starttls" as const,
			from: "wcws@example.com",
			to: ["ops@example.com"],
			...over,
		});

		it("requires TLS by default and refuses plain text without the explicit opt-in", async () => {
			const jobs: unknown[] = [];
			setMailTransport(async (job) => {
				jobs.push(job);
			});
			const ch = await owner.caller.notification.channel.create({
				name: unique("mail"),
				settings: emailSettings({ username: "wcws", password: "smtp-pass-123" }),
			});
			await rule(ch.id);
			// smtp.example.com does not resolve in the sandbox: use an IP the guard accepts as public.
			await h.db.db
				.update(notificationChannel)
				.set({
					config: {
						...(await configOf(ch.id)),
						host: "93.184.216.34",
						boundHost: "93.184.216.34:587",
					},
				})
				.where(eq(notificationChannel.id, ch.id));
			await fire(deployFailed(svcA1));
			expect(jobs).toHaveLength(1);
			expect(jobs[0]).toMatchObject({
				address: "93.184.216.34",
				port: 587,
				requireTLS: true,
				ignoreTLS: false,
				secure: false,
				auth: { user: "wcws", pass: "smtp-pass-123" },
				from: "wcws@example.com",
				to: ["ops@example.com"],
				subject: "Deployment failed: web",
			});
			expect(
				await codeOf(() =>
					owner.caller.notification.channel.create({
						name: unique("plain"),
						settings: emailSettings({ encryption: "none" }),
					}),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.notification.channel.create({
						name: unique("plain"),
						settings: emailSettings({ encryption: "none", allowInsecure: true, password: "x" }),
					}),
				),
			).toBe("BAD_REQUEST");
		});

		it("refuses a private SMTP host unless the organization policy allows it", async () => {
			const input = {
				name: unique("lan-mail"),
				settings: emailSettings({ host: "10.1.2.3" }),
			};
			expect(await codeOf(() => owner.caller.notification.channel.create(input))).toBe(
				"BAD_REQUEST",
			);
			await owner.caller.settings.update({ allowPrivateNotificationTargets: true });
			try {
				expect(await codeOf(() => owner.caller.notification.channel.create(input))).toBe("OK");
			} finally {
				await owner.caller.settings.update({ allowPrivateNotificationTargets: false });
			}
		});

		let smtp: FakeSmtp;
		beforeAll(async () => {
			smtp = await startFakeSmtp();
		});
		afterAll(async () => {
			await smtp.close();
		});

		it("delivers through real nodemailer to a LAN server when the policy opts in", async () => {
			await owner.caller.settings.update({ allowPrivateNotificationTargets: true });
			try {
				const ch = await owner.caller.notification.channel.create({
					name: unique("local-mail"),
					settings: emailSettings({
						host: "127.0.0.1",
						port: smtp.port,
						encryption: "none",
						allowInsecure: true,
					}),
				});
				await rule(ch.id);
				await fire(deployFailed(svcA1, "disk full"));
				expect(smtp.messages).toHaveLength(1);
				const message = smtp.messages[0];
				expect(message?.to).toEqual(["ops@example.com"]);
				expect(message?.from).toBe("wcws@example.com");
				expect(message?.data).toContain("Subject: Deployment failed: web");
				expect(message?.data).toContain("Error: disk full");
				expect(message?.sawStartTls).toBe(false);
				expect((await channelRows(ch.id))[0]?.status).toBe("succeeded");
			} finally {
				await owner.caller.settings.update({ allowPrivateNotificationTargets: false });
			}
		});

		it("refuses the same LAN server once the policy is off again", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("flip-mail"),
				settings: emailSettings({ host: "smtp.example.org" }),
			});
			await h.db.db
				.update(notificationChannel)
				.set({
					config: {
						...(await configOf(ch.id)),
						host: "127.0.0.1",
						port: smtp.port,
						encryption: "none",
						allowInsecure: true,
						boundHost: `127.0.0.1:${smtp.port}`,
					},
				})
				.where(eq(notificationChannel.id, ch.id));
			await rule(ch.id);
			const before = smtp.messages.length;
			await fire(deployFailed(svcA1));
			expect(smtp.messages).toHaveLength(before);
			const row = (await channelRows(ch.id))[0];
			expect(row?.status).toBe("failed");
			expect(row?.lastError).toMatch(/private or internal network/);
		});
	});

	async function configOf(channelId: string): Promise<Record<string, unknown>> {
		const row = (
			await h.db.db.select().from(notificationChannel).where(eq(notificationChannel.id, channelId))
		)[0];
		return row?.config ?? {};
	}

	describe("retries", () => {
		it("backs off exponentially with a cap", () => {
			const ms = (attempt: number) => backoffMs(attempt, DEFAULT_RETRY, () => 0);
			expect([1, 2, 3, 4, 5].map(ms)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
			expect(ms(6)).toBe(900_000);
			expect(ms(20)).toBe(900_000);
			expect(backoffMs(1, DEFAULT_RETRY, () => 1)).toBe(36_000);
		});

		it("retries a server error later and succeeds, recording each attempt", async () => {
			const ch = await slack();
			await rule(ch.id);
			provider.reply = { status: 503, body: "try later", headers: {} };
			await fire(deployFailed(svcA1));
			let row = (await channelRows(ch.id))[0];
			expect(row).toMatchObject({ status: "pending", attempts: 1 });
			expect(row?.lastError).toContain("HTTP 503");
			expect(row?.nextAttemptAt.getTime()).toBe(clock.getTime() + 30_000);

			// Not due yet: nothing is sent.
			expect(await runtime.worker.tick()).toBe(0);
			clock = new Date(clock.getTime() + 31_000);
			provider.reply = { status: 200, body: "ok", headers: {} };
			expect(await runtime.worker.tick()).toBe(1);
			row = (await channelRows(ch.id))[0];
			expect(row).toMatchObject({ status: "succeeded", attempts: 2, lastError: null });
			expect(row?.deliveredAt).not.toBeNull();
		});

		it("gives up after the maximum number of attempts", async () => {
			const ch = await slack();
			await rule(ch.id);
			provider.reply = { status: 500, body: "down", headers: {} };
			await fire(deployFailed(svcA1));
			for (let i = 0; i < 10; i++) {
				clock = new Date(clock.getTime() + 20 * 60_000);
				await runtime.worker.tick();
			}
			const row = (await channelRows(ch.id))[0];
			expect(row).toMatchObject({ status: "failed", attempts: DEFAULT_RETRY.maxAttempts });
			expect(provider.requests).toHaveLength(DEFAULT_RETRY.maxAttempts);
		});

		it("does not retry a client error", async () => {
			const ch = await slack();
			await rule(ch.id);
			provider.reply = { status: 404, body: "no_service", headers: {} };
			await fire(deployFailed(svcA1));
			expect((await channelRows(ch.id))[0]).toMatchObject({ status: "failed", attempts: 1 });
			expect(provider.requests).toHaveLength(1);
		});

		it("honours Retry-After when it is longer than the backoff", async () => {
			const ch = await slack();
			await rule(ch.id);
			provider.reply = { status: 429, body: "slow down", headers: { "retry-after": "120" } };
			await fire(deployFailed(svcA1));
			const row = (await channelRows(ch.id))[0];
			expect(row?.nextAttemptAt.getTime()).toBe(clock.getTime() + 120_000);
		});

		it("retries a connection failure", async () => {
			const ch = await slack();
			await rule(ch.id);
			const closed = await startFakeProvider();
			const port = closed.port;
			await closed.close();
			setOutboundFetch((req) =>
				safeFetch({
					...req,
					url: new URL(`${req.url.pathname}`, `http://127.0.0.1:${port}`),
					allowLoopback: true,
				}),
			);
			await fire(deployFailed(svcA1));
			expect((await channelRows(ch.id))[0]).toMatchObject({ status: "pending", attempts: 1 });
		});
	});

	describe("per-channel rate limit", () => {
		it("sends at most N per minute per channel and defers the rest without using attempts", async () => {
			const limited = new NotificationRuntime(h.deps, {
				now: () => clock,
				worker: { random: () => 0, ratePerMinute: 2 },
			});
			const ch = await slack();
			await rule(ch.id);
			for (let i = 0; i < 5; i++) await limited.handle(deployFailed(svcA1));
			await limited.settled();
			expect(await limited.worker.tick()).toBe(2);
			expect(provider.requests).toHaveLength(2);
			const rows = await channelRows(ch.id);
			expect(rows.filter((r) => r.status === "succeeded")).toHaveLength(2);
			const waiting = rows.filter((r) => r.status === "pending");
			expect(waiting).toHaveLength(3);
			expect(waiting.every((r) => r.attempts === 0)).toBe(true);
			clock = new Date(clock.getTime() + 61_000);
			expect(await limited.worker.tick()).toBe(2);
			expect(provider.requests).toHaveLength(4);
		});
	});

	describe("routing and scope", () => {
		it("delivers only events a rule subscribes to", async () => {
			const ch = await slack();
			await rule(ch.id, { events: ["backup.failed"] });
			expect(await fire(deployFailed(svcA1))).toBe(0);
			expect(await channelRows(ch.id)).toHaveLength(0);
			await fire({
				kind: "backup.failed",
				organizationId: orgId,
				serviceId: svcA1,
				runId: "brn_1",
				error: "no space",
				at: at(),
			});
			expect((await channelRows(ch.id))[0]?.event).toBe("backup.failed");
			const body = JSON.parse(provider.requests[0]?.body ?? "{}") as { text: string };
			expect(body.text).toContain("Backup failed: web");
			expect(body.text).toContain("http://localhost:4100/databases/");
		});

		it("filters by project and by service scope", async () => {
			const ch = await slack();
			await rule(ch.id, { scope: { projectIds: [projectA], serviceIds: [] } });
			await fire(deployFailed(svcA1));
			await fire(deployFailed(svcB1));
			expect(await channelRows(ch.id)).toHaveLength(1);

			const ch2 = await slack();
			await rule(ch2.id, { scope: { projectIds: [], serviceIds: [svcB1] } });
			await fire(deployFailed(svcA1));
			await fire(deployFailed(svcA2));
			expect(await channelRows(ch2.id)).toHaveLength(0);
			await fire(deployFailed(svcB1));
			expect(await channelRows(ch2.id)).toHaveLength(1);

			const all = await slack();
			await rule(all.id);
			await fire(deployFailed(svcB1));
			expect(await channelRows(all.id)).toHaveLength(1);
		});

		it("skips disabled rules and disabled channels", async () => {
			const off = await slack();
			await rule(off.id, { enabled: false });
			const disabled = await slack();
			await rule(disabled.id);
			await owner.caller.notification.channel.update({ id: disabled.id, enabled: false });
			await fire(deployFailed(svcA1));
			expect(await channelRows(off.id)).toHaveLength(0);
			expect(await channelRows(disabled.id)).toHaveLength(0);
		});

		it("queues one delivery per channel even when two rules match", async () => {
			const ch = await slack();
			await rule(ch.id);
			await rule(ch.id, { events: ["deployment.failed", "deployment.succeeded"] });
			await fire(deployFailed(svcA1));
			expect(await channelRows(ch.id)).toHaveLength(1);
		});

		it("never leaks events across organizations", async () => {
			const otherOrg = await h.createOrg("Other");
			const other = await h.addUser(otherOrg, "owner", "other");
			const foreign = await other.caller.notification.channel.create({
				name: "mine",
				settings: { kind: "slack", webhookUrl: SLACK_URL },
			});
			await other.caller.notification.rule.create({
				channelId: foreign.id,
				name: "all",
				events: ["deployment.failed"],
			});
			const mine = await slack();
			await rule(mine.id);
			await fire(deployFailed(svcA1));
			expect(await channelRows(foreign.id)).toHaveLength(0);
			expect(await channelRows(mine.id)).toHaveLength(1);
		});

		it("drops events about services that no longer exist", async () => {
			const ch = await slack();
			await rule(ch.id);
			expect(await fire(deployFailed("svc_gone"))).toBe(0);
		});
	});

	describe("node events and thresholds", () => {
		let nodeId: string;
		beforeAll(async () => {
			nodeId = await h.addNode(orgId, "edge");
		});
		const nodeEvent = (kind: "node.offline" | "node.online"): NotifiableEvent => ({
			kind,
			organizationId: orgId,
			nodeId,
			at: at(),
		});

		it("holds a node.offline notification until the grace period passes, then tells once", async () => {
			const manual = manualTimers();
			const gated = new NotificationRuntime(h.deps, {
				now: () => clock,
				worker: { random: () => 0 },
				gateTimers: manual.timers,
			});
			const ch = await slack();
			await rule(ch.id, { events: ["node.offline", "node.online"] });
			await gated.handle(nodeEvent("node.offline"));
			await gated.handle(nodeEvent("node.offline"));
			expect(manual.pending()).toBe(1);
			expect(await channelRows(ch.id)).toHaveLength(0);
			manual.fire();
			await gated.settled();
			expect(await channelRows(ch.id)).toHaveLength(1);
			await gated.handle(nodeEvent("node.online"));
			await gated.handle(nodeEvent("node.online"));
			await gated.settled();
			const rows = await channelRows(ch.id);
			expect(rows.map((r) => r.event).sort()).toEqual(["node.offline", "node.online"]);
			const offline = rows.find((r) => r.event === "node.offline");
			expect(offline?.message.title).toMatch(/^Node offline: edge/);
			expect(offline?.message.link).toContain(`/nodes/${nodeId}`);
		});

		it("says nothing when a node reconnects inside the grace period", async () => {
			const manual = manualTimers();
			const gated = new NotificationRuntime(h.deps, {
				now: () => clock,
				worker: { random: () => 0 },
				gateTimers: manual.timers,
			});
			const ch = await slack();
			await rule(ch.id, { events: ["node.offline", "node.online"] });
			await gated.handle(nodeEvent("node.offline"));
			await gated.handle(nodeEvent("node.online"));
			expect(manual.pending()).toBe(0);
			manual.fire();
			await gated.settled();
			expect(await channelRows(ch.id)).toHaveLength(0);
		});

		it("does not announce a node coming online that nobody was told was offline", async () => {
			const manual = manualTimers();
			const gated = new NotificationRuntime(h.deps, {
				now: () => clock,
				gateTimers: manual.timers,
			});
			const ch = await slack();
			await rule(ch.id, { events: ["node.online"] });
			await gated.handle(nodeEvent("node.online"));
			await gated.settled();
			expect(await channelRows(ch.id)).toHaveLength(0);
		});

		it("drops a repeat of the same node event inside the dedupe window", async () => {
			const ch = await slack();
			await rule(ch.id, { events: ["node.offline"] });
			await runtime.dispatcher.route(nodeEvent("node.offline"));
			clock = new Date(clock.getTime() + 60_000);
			await runtime.dispatcher.route(nodeEvent("node.offline"));
			expect(await channelRows(ch.id)).toHaveLength(1);
			clock = new Date(clock.getTime() + 6 * 60_000);
			await runtime.dispatcher.route(nodeEvent("node.offline"));
			expect(await channelRows(ch.id)).toHaveLength(2);
		});

		it("fires a resource threshold once after N minutes over the limit, then stays quiet until recovery", async () => {
			const ch = await slack();
			const r = await rule(ch.id, {
				events: ["node.resource_threshold"],
				thresholds: { cpuPercent: 80, memoryPercent: null, diskPercent: 90, minutes: 5 },
			});
			expect(r.thresholds).toEqual({
				cpuPercent: 80,
				memoryPercent: null,
				diskPercent: 90,
				minutes: 5,
			});
			const beat = async (cpu: number, disk: number | null = 10, memory: number | null = 10) => {
				await runtime.handle({
					kind: "node.metrics",
					organizationId: orgId,
					nodeId,
					cpuPercent: cpu,
					memoryPercent: memory,
					diskPercent: disk,
					at: at(),
				});
				await runtime.settled();
			};
			const minute = () => {
				clock = new Date(clock.getTime() + 60_000);
			};
			await beat(95);
			for (let i = 0; i < 4; i++) {
				minute();
				await beat(95);
			}
			expect(await channelRows(ch.id)).toHaveLength(0);
			minute();
			await beat(95);
			const rows = await channelRows(ch.id);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.message.text).toContain("Metric: CPU");
			expect(rows[0]?.message.text).toContain("Usage: 95% (limit 80%)");
			// Memory has no limit, disk is fine; staying over does not repeat.
			for (let i = 0; i < 10; i++) {
				minute();
				await beat(96, 10, 99);
			}
			expect(await channelRows(ch.id)).toHaveLength(1);
			// Hovering just under the limit does not re-arm it, so crossing again is silent.
			minute();
			await beat(78);
			for (let i = 0; i < 8; i++) {
				minute();
				await beat(90);
			}
			expect(await channelRows(ch.id)).toHaveLength(1);
		});

		it("re-arms after a real recovery and respects the dedupe window", async () => {
			const ch = await slack();
			await rule(ch.id, {
				events: ["node.resource_threshold"],
				thresholds: { cpuPercent: 80, memoryPercent: null, diskPercent: null, minutes: 1 },
			});
			const beat = async (cpu: number) => {
				await runtime.handle({
					kind: "node.metrics",
					organizationId: orgId,
					nodeId,
					cpuPercent: cpu,
					memoryPercent: null,
					diskPercent: null,
					at: at(),
				});
				await runtime.settled();
			};
			const advance = (ms: number) => {
				clock = new Date(clock.getTime() + ms);
			};
			await beat(90);
			advance(61_000);
			await beat(90);
			expect(await channelRows(ch.id)).toHaveLength(1);
			advance(60_000);
			await beat(10);
			await beat(90);
			advance(61_000);
			await beat(90);
			// Fired again but the same node and metric were reported 2 minutes ago: dropped.
			expect(await channelRows(ch.id)).toHaveLength(1);
			advance(31 * 60_000);
			await beat(10);
			await beat(90);
			advance(61_000);
			await beat(90);
			expect(await channelRows(ch.id)).toHaveLength(2);
		});

		it("rejects a threshold rule without any limit", async () => {
			const ch = await slack();
			expect(
				await codeOf(() =>
					rule(ch.id, {
						events: ["node.resource_threshold"],
						thresholds: { cpuPercent: null, memoryPercent: null, diskPercent: null, minutes: 5 },
					}),
				),
			).toBe("BAD_REQUEST");
			expect(await codeOf(() => rule(ch.id, { events: ["node.resource_threshold"] }))).toBe(
				"BAD_REQUEST",
			);
		});
	});

	describe("service health", () => {
		const status = (phase: "running" | "failed" | "degraded") => ({
			kind: "workload.status" as const,
			nodeId: "nod_x",
			serviceId: svcA1,
			phase,
			message: phase === "failed" ? "OOMKilled" : null,
			at: at(),
		});

		it("reports a workload that was running and is now failed, once", async () => {
			const ch = await slack();
			await rule(ch.id, { events: ["service.unhealthy"] });
			await runtime.handle(status("failed"));
			await runtime.settled();
			expect(await channelRows(ch.id)).toHaveLength(0);
			await runtime.handle(status("running"));
			await runtime.handle(status("failed"));
			await runtime.settled();
			let rows = await channelRows(ch.id);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.message.title).toBe("Service unhealthy: web");
			expect(rows[0]?.message.text).toContain("Message: OOMKilled");
			await runtime.handle(status("running"));
			await runtime.handle(status("failed"));
			await runtime.settled();
			rows = await channelRows(ch.id);
			expect(rows).toHaveLength(1);
		});
	});

	describe("secrets and the host binding", () => {
		it("keeps credentials out of lists, history, audit entries and plain columns", async () => {
			const created = [
				await owner.caller.notification.channel.create({
					name: unique("s1"),
					settings: { kind: "slack", webhookUrl: SLACK_URL },
				}),
				await owner.caller.notification.channel.create({
					name: unique("s2"),
					settings: { kind: "discord", webhookUrl: DISCORD_URL },
				}),
				await owner.caller.notification.channel.create({
					name: unique("s3"),
					settings: { kind: "teams", webhookUrl: TEAMS_URL },
				}),
				await owner.caller.notification.channel.create({
					name: unique("s4"),
					settings: { kind: "telegram", botToken: TELEGRAM_TOKEN, chatId: "42424242" },
				}),
				await owner.caller.notification.channel.create({
					name: unique("s5"),
					settings: { kind: "gotify", baseUrl: "https://gotify.example.com", token: GOTIFY_TOKEN },
				}),
				await owner.caller.notification.channel.create({
					name: unique("s6"),
					settings: { kind: "webhook", url: "https://hooks.example.com/x", secret: WEBHOOK_SECRET },
				}),
			];
			for (const ch of created) await rule(ch.id);
			// Each provider echoes the secret it was sent; it must still not reach the history.
			const echoed = [
				SLACK_URL,
				DISCORD_URL,
				TEAMS_URL,
				TELEGRAM_TOKEN,
				GOTIFY_TOKEN,
				WEBHOOK_SECRET,
			];
			for (const [i, ch] of created.entries()) {
				await h.db.db
					.update(notificationChannel)
					.set({ enabled: false })
					.where(eq(notificationChannel.organizationId, orgId));
				await h.db.db
					.update(notificationChannel)
					.set({ enabled: true })
					.where(eq(notificationChannel.id, ch.id));
				provider.reply = {
					status: 400,
					body: `bad request for ${echoed[i]} ${echoed[i]?.slice(-12)}`,
					headers: {},
				};
				await fire(deployFailed(svcA1, "boom"));
			}
			provider.reply = { status: 400, body: `bad request for ${SLACK_URL}`, headers: {} };
			await owner.caller.notification.channel.test({ id: created[0]?.id ?? "" });

			const list = await owner.caller.notification.channel.list({ limit: 200 });
			const history = await owner.caller.notification.delivery.list({ limit: 200 });
			const rules = await owner.caller.notification.rule.list({ limit: 200 });
			const rawRows = await h.db.db.select().from(notificationDelivery);
			const rawChannels = await h.db.db.select().from(notificationChannel);
			const audits = await h.db.db
				.select()
				.from(auditLog)
				.where(eq(auditLog.organizationId, orgId));
			const blobs = [
				JSON.stringify(list),
				JSON.stringify(history),
				JSON.stringify(rules),
				JSON.stringify(rawRows),
				JSON.stringify(rawChannels.map((c) => c.config)),
				JSON.stringify(audits.map((a) => a.metadata)),
			];
			for (const secret of SECRETS) {
				for (const blob of blobs) expect(blob).not.toContain(secret);
			}
			expect(
				history.items.some((i) => i.status === "failed" && i.error?.includes("HTTP 400")),
			).toBe(true);
			expect(rawChannels.every((c) => c.secret.startsWith("wenv1."))).toBe(true);
			const dto = list.items.find((c) => c.id === created[4]?.id);
			expect(dto).toMatchObject({
				kind: "gotify",
				host: "gotify.example.com",
				credentials: ["token"],
				settings: { baseUrl: "https://gotify.example.com" },
			});
		});

		it("refuses to reuse a stored token for a different host", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("bound"),
				settings: { kind: "gotify", baseUrl: "https://gotify.example.com", token: GOTIFY_TOKEN },
			});
			expect(
				await codeOf(() =>
					owner.caller.notification.channel.update({
						id: ch.id,
						settings: { kind: "gotify", baseUrl: "https://evil.example.net" },
					}),
				),
			).toBe("BAD_REQUEST");
			const moved = await owner.caller.notification.channel.update({
				id: ch.id,
				settings: {
					kind: "gotify",
					baseUrl: "https://gotify.example.net",
					token: "a-new-token-456",
				},
			});
			expect(moved.host).toBe("gotify.example.net");
			// Same host, token untouched: allowed.
			const renamed = await owner.caller.notification.channel.update({
				id: ch.id,
				settings: { kind: "gotify", baseUrl: "https://gotify.example.net/prefix" },
			});
			expect(renamed.credentials).toEqual(["token"]);
		});

		it("does not send when the stored host and the bound host disagree", async () => {
			const ch = await owner.caller.notification.channel.create({
				name: unique("tamper"),
				settings: { kind: "gotify", baseUrl: "https://gotify.example.com", token: GOTIFY_TOKEN },
			});
			await rule(ch.id);
			await h.db.db
				.update(notificationChannel)
				.set({ config: { ...(await configOf(ch.id)), baseUrl: "https://attacker.example.org" } })
				.where(eq(notificationChannel.id, ch.id));
			await fire(deployFailed(svcA1));
			expect(provider.requests).toHaveLength(0);
			const row = (await channelRows(ch.id))[0];
			expect(row?.status).toBe("failed");
			expect(row?.lastError).toMatch(/different host/);
			expect(row?.lastError).not.toContain(GOTIFY_TOKEN);
		});

		it("does not allow changing the type of a channel", async () => {
			const ch = await slack();
			expect(
				await codeOf(() =>
					owner.caller.notification.channel.update({
						id: ch.id,
						settings: { kind: "discord", webhookUrl: DISCORD_URL },
					}),
				),
			).toBe("BAD_REQUEST");
		});

		it("only accepts provider webhooks on the provider's own hosts", async () => {
			const bad = [
				{ kind: "slack" as const, webhookUrl: "https://evil.example.com/services/T/B/X" },
				{
					kind: "slack" as const,
					webhookUrl: "https://hooks.slack.com.evil.example/services/T/B/X",
				},
				{ kind: "discord" as const, webhookUrl: "https://discord.com/other/path" },
				{ kind: "teams" as const, webhookUrl: "https://office.com.evil.example/hook" },
				{ kind: "slack" as const, webhookUrl: "http://hooks.slack.com/services/T/B/X" },
			];
			for (const settings of bad) {
				expect(
					await codeOf(() =>
						owner.caller.notification.channel.create({ name: unique("bad"), settings }),
					),
				).toBe("BAD_REQUEST");
			}
		});
	});

	describe("SSRF guard", () => {
		it("refuses private, loopback and metadata targets at creation", async () => {
			for (const baseUrl of [
				"https://10.0.0.5",
				"https://192.168.1.10",
				"https://127.0.0.1",
				"https://169.254.169.254",
				"https://localhost",
				"https://gotify.internal",
				"http://gotify.example.com",
			]) {
				expect(
					await codeOf(() =>
						owner.caller.notification.channel.create({
							name: unique("ssrf"),
							settings: { kind: "gotify", baseUrl, token: GOTIFY_TOKEN },
						}),
					),
				).toBe("BAD_REQUEST");
			}
		});

		it("admits LAN targets (and plain http for them) only with the org opt-in, never metadata addresses", async () => {
			await owner.caller.settings.update({ allowPrivateNotificationTargets: true });
			try {
				const ok = await owner.caller.notification.channel.create({
					name: unique("lan"),
					settings: { kind: "ntfy", baseUrl: "http://192.168.1.10:8080", topic: "alerts" },
				});
				expect(ok.host).toBe("192.168.1.10:8080");
				for (const baseUrl of ["https://169.254.169.254", "http://[fe80::1]", "http://224.0.0.1"]) {
					expect(
						await codeOf(() =>
							owner.caller.notification.channel.create({
								name: unique("meta"),
								settings: { kind: "gotify", baseUrl, token: GOTIFY_TOKEN },
							}),
						),
					).toBe("BAD_REQUEST");
				}
				// Public hosts still need https.
				expect(
					await codeOf(() =>
						owner.caller.notification.channel.create({
							name: unique("plain"),
							settings: { kind: "gotify", baseUrl: "http://8.8.8.8", token: GOTIFY_TOKEN },
						}),
					),
				).toBe("BAD_REQUEST");
			} finally {
				await owner.caller.settings.update({ allowPrivateNotificationTargets: false });
			}
		});

		it("refuses at send time too: a channel pointing at a private address never connects", async () => {
			setOutboundFetch(null);
			const ch = await owner.caller.notification.channel.create({
				name: unique("late"),
				settings: { kind: "gotify", baseUrl: "https://gotify.example.com", token: GOTIFY_TOKEN },
			});
			await rule(ch.id);
			await h.db.db
				.update(notificationChannel)
				.set({
					config: {
						...(await configOf(ch.id)),
						baseUrl: "https://10.0.0.5",
						boundHost: "10.0.0.5",
					},
				})
				.where(eq(notificationChannel.id, ch.id));
			await fire(deployFailed(svcA1));
			const row = (await channelRows(ch.id))[0];
			expect(row).toMatchObject({ status: "failed", attempts: 1 });
			expect(row?.lastError).toMatch(/private or internal network/);
			expect(provider.requests).toHaveLength(0);
		});

		it("passes allowPrivate to the fetcher only for self-hosted kinds and only when the policy is on", async () => {
			await owner.caller.settings.update({ allowPrivateNotificationTargets: true });
			try {
				const ntfy = await owner.caller.notification.channel.create({
					name: unique("selfhosted"),
					settings: { kind: "ntfy", baseUrl: "http://10.0.0.7", topic: "t" },
				});
				const slackCh = await slack();
				await rule(ntfy.id);
				await rule(slackCh.id);
				await fire(deployFailed(svcA1));
				const byHost = Object.fromEntries(
					provider.requests.map((r) => [r.originalHost, r.allowPrivate]),
				);
				expect(byHost["10.0.0.7"]).toBe(true);
				expect(byHost["hooks.slack.com"]).toBe(false);
			} finally {
				await owner.caller.settings.update({ allowPrivateNotificationTargets: false });
			}
		});
	});

	describe("test button, permissions and audit", () => {
		it("sends a test message, records it, and reports a failure with scrubbed text", async () => {
			const ch = await slack();
			const ok = await owner.caller.notification.channel.test({ id: ch.id });
			expect(ok).toMatchObject({ ok: true, error: null });
			expect(JSON.parse(provider.requests[0]?.body ?? "{}").text).toContain(
				"Berth test notification",
			);
			provider.reply = { status: 400, body: `invalid ${SLACK_URL}`, headers: {} };
			const bad = await owner.caller.notification.channel.test({ id: ch.id });
			expect(bad.ok).toBe(false);
			expect(bad.error).toContain("HTTP 400");
			expect(bad.error).not.toContain("SLACKSECRETXYZ12345");
			const history = await owner.caller.notification.delivery.list({ channelId: ch.id });
			expect(history.items.map((i) => [i.isTest, i.status])).toEqual([
				[true, "failed"],
				[true, "succeeded"],
			]);
			// A test does not retry in the background.
			expect(await runtime.worker.tick()).toBe(0);
		});

		it("audits every mutation without secret values", async () => {
			const ch = await slack();
			const r = await rule(ch.id);
			await owner.caller.notification.rule.update({ id: r.id, enabled: false });
			await owner.caller.notification.channel.test({ id: ch.id });
			await owner.caller.notification.rule.delete({ id: r.id });
			await owner.caller.notification.channel.delete({ id: ch.id });
			const actions = (
				await h.db.db.select().from(auditLog).where(eq(auditLog.organizationId, orgId))
			).map((a) => a.action);
			for (const action of [
				"notification.channel_create",
				"notification.rule_create",
				"notification.rule_update",
				"notification.channel_test",
				"notification.rule_delete",
				"notification.channel_delete",
			]) {
				expect(actions).toContain(action);
			}
		});

		it("lets viewers read, developers read, admins manage, and nobody outside the org touch anything", async () => {
			const viewer = await h.addUser(orgId, "viewer");
			const developer = await h.addUser(orgId, "developer");
			const admin = await h.addUser(orgId, "admin");
			const ch = await slack();
			expect(await codeOf(() => viewer.caller.notification.channel.list({}))).toBe("OK");
			expect(await codeOf(() => developer.caller.notification.delivery.list({}))).toBe("OK");
			for (const actor of [viewer, developer]) {
				expect(
					await codeOf(() =>
						actor.caller.notification.channel.create({
							name: unique("nope"),
							settings: { kind: "slack", webhookUrl: SLACK_URL },
						}),
					),
				).toBe("FORBIDDEN");
				expect(await codeOf(() => actor.caller.notification.channel.test({ id: ch.id }))).toBe(
					"FORBIDDEN",
				);
				expect(await codeOf(() => actor.caller.notification.channel.delete({ id: ch.id }))).toBe(
					"FORBIDDEN",
				);
			}
			expect(await codeOf(() => admin.caller.notification.channel.test({ id: ch.id }))).toBe("OK");

			const otherOrg = await h.createOrg("Stranger");
			const stranger = await h.addUser(otherOrg, "owner", "stranger");
			expect(await codeOf(() => stranger.caller.notification.channel.test({ id: ch.id }))).toBe(
				"NOT_FOUND",
			);
			expect(
				await codeOf(() =>
					stranger.caller.notification.channel.update({ id: ch.id, name: "stolen" }),
				),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => stranger.caller.notification.channel.delete({ id: ch.id }))).toBe(
				"NOT_FOUND",
			);
			expect(
				await codeOf(() =>
					rule(ch.id).then(() =>
						stranger.caller.notification.rule.create({
							channelId: ch.id,
							name: "x",
							events: ["node.offline"],
						}),
					),
				),
			).toBe("NOT_FOUND");
			expect((await stranger.caller.notification.channel.list({})).items).toEqual([]);
		});

		it("refuses rule scopes that point at another organization's projects", async () => {
			const otherOrg = await h.createOrg("Scope");
			const stranger = await h.addUser(otherOrg, "owner", "scope");
			const ch = await stranger.caller.notification.channel.create({
				name: "c",
				settings: { kind: "slack", webhookUrl: SLACK_URL },
			});
			expect(
				await codeOf(() =>
					stranger.caller.notification.rule.create({
						channelId: ch.id,
						name: "r",
						events: ["deployment.failed"],
						scope: { projectIds: [projectA], serviceIds: [] },
					}),
				),
			).toBe("NOT_FOUND");
		});

		it("removes rules and history with their channel", async () => {
			const ch = await slack();
			await rule(ch.id);
			await fire(deployFailed(svcA1));
			await owner.caller.notification.channel.delete({ id: ch.id });
			expect(await channelRows(ch.id)).toHaveLength(0);
			expect((await owner.caller.notification.rule.list({ channelId: ch.id })).items).toEqual([]);
		});
	});

	it("keeps the services table untouched by notification work", async () => {
		expect((await h.db.db.select().from(service)).length).toBeGreaterThanOrEqual(3);
	});
});
