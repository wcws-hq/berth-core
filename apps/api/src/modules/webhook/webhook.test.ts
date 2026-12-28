import { randomUUID } from "node:crypto";
import { service, webhookDelivery } from "@wcws/db";
import { MAX_CHANGED_FILES } from "@wcws/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import {
	type EngineCall,
	fakeProviderApi,
	hmacSha256,
	recordingEngine,
} from "../../../test/integrations";
import { setOutboundFetch } from "../../safe-fetch";
import { setDeployEngine } from "./engine-port";
import { MAX_WEBHOOK_BYTES, WEBHOOK_ROUTES } from "./http";

type Kind = "github" | "gitlab" | "gitea" | "bitbucket" | "generic";
type Provider = { id: string; secret: string };
type Reply = { status: number; body: Record<string, unknown> };

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA2 = "ffeeddccbbaa00998877665544332211ffeeddcc";

/** The same event with a different body, so it is not mistaken for a replay. */
const unique = (body: string): string =>
	JSON.stringify({ ...JSON.parse(body), nonce: randomUUID() });

describe("git webhooks", () => {
	let h: Harness;
	let owner: Actor;
	let orgId: string;
	let nodeId: string;
	let envId: string;
	const providers = {} as Record<Kind, Provider>;
	const services: Record<string, string> = {};
	let rec = recordingEngine();

	const hook = async (
		providerId: string,
		headers: Record<string, string>,
		body: string,
	): Promise<Reply> => {
		const res = await h.app.request(`/hooks/git/${providerId}`, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body,
		});
		return { status: res.status, body: (await res.json()) as Record<string, unknown> };
	};

	async function makeProvider(kind: Kind): Promise<Provider> {
		const input =
			kind === "gitea" || kind === "generic"
				? { name: kind, kind, baseUrl: `https://${kind}.example.com`, token: "t" }
				: kind === "bitbucket"
					? { name: kind, kind, username: "alice", token: "t" }
					: { name: kind, kind, token: "t" };
		const created = await owner.caller.gitProvider.create(input);
		const info = await owner.caller.gitProvider.webhookInfo({ id: created.id });
		return { id: created.id, secret: info.secret };
	}

	async function makeService(
		name: string,
		providerId: string,
		repoUrl: string,
		opts: { ref?: string; autoDeploy?: boolean; previews?: boolean; stopped?: boolean } = {},
	): Promise<string> {
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name,
			spec: sampleSpec(nodeId, {
				source: { type: "git", repoUrl, ref: opts.ref ?? "main", gitProviderId: providerId },
			}),
		});
		await owner.caller.service.setTriggers({
			id: svc.id,
			autoDeploy: opts.autoDeploy ?? false,
			previewsEnabled: opts.previews ?? false,
		});
		if (opts.stopped) {
			await h.db.db.update(service).set({ desiredState: "stopped" }).where(eq(service.id, svc.id));
		}
		services[name] = svc.id;
		return svc.id;
	}

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Hooks");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		setOutboundFetch(fakeProviderApi().fetcher);
		const project = await owner.caller.project.create({ name: "Hooked" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Prod" })).id;
		for (const kind of ["github", "gitlab", "gitea", "bitbucket", "generic"] as const) {
			providers[kind] = await makeProvider(kind);
		}
		const gh = providers.github.id;
		await makeService("auto", gh, "https://github.com/acme/web.git", { autoDeploy: true });
		await makeService("auto2", gh, "https://GitHub.com/Acme/Web", { autoDeploy: true });
		await makeService("preview", gh, "https://github.com/acme/web.git", { previews: true });
		await makeService("off", gh, "https://github.com/acme/web.git");
		await makeService("develop", gh, "https://github.com/acme/web.git", {
			ref: "develop",
			autoDeploy: true,
		});
		await makeService("other-repo", gh, "https://github.com/acme/other.git", { autoDeploy: true });
		await makeService("stopped", gh, "https://github.com/acme/web.git", {
			autoDeploy: true,
			stopped: true,
		});
		await makeService("gl", providers.gitlab.id, "https://gitlab.com/acme/web.git", {
			autoDeploy: true,
			previews: true,
		});
		await makeService("gt", providers.gitea.id, "https://gitea.example.com/acme/web", {
			autoDeploy: true,
			previews: true,
		});
		await makeService("bb", providers.bitbucket.id, "https://bitbucket.org/acme/web.git", {
			autoDeploy: true,
			previews: true,
		});
		await makeService("gn", providers.generic.id, "https://generic.example.com/acme/web", {
			autoDeploy: true,
		});
	});
	afterAll(async () => {
		setDeployEngine(null);
		setOutboundFetch(null);
		await h.close();
	});
	beforeEach(() => {
		rec = recordingEngine();
		setDeployEngine(rec.engine);
	});

	const ids = (...names: string[]) => names.map((n) => services[n]).sort();
	const deployed = (op: EngineCall["op"]) =>
		rec.calls
			.filter((c) => c.op === op)
			.map((c) => c.serviceId)
			.sort();

	// ---- GitHub ---------------------------------------------------------------------------

	const ghRepo = {
		clone_url: "https://github.com/acme/web.git",
		html_url: "https://github.com/acme/web",
		full_name: "acme/web",
	};
	const ghPush = (over: Record<string, unknown> = {}) =>
		JSON.stringify({
			ref: "refs/heads/main",
			after: SHA,
			repository: ghRepo,
			nonce: randomUUID(),
			...over,
		});
	const ghPr = (action: string, over: { head?: Record<string, unknown>; number?: number } = {}) =>
		JSON.stringify({
			action,
			number: over.number ?? 7,
			nonce: randomUUID(),
			pull_request: {
				head: { ref: "feature-x", sha: SHA2, repo: { full_name: "acme/web" }, ...over.head },
				base: { ref: "main", repo: { full_name: "acme/web" } },
			},
			repository: ghRepo,
		});
	const ghHeaders = (
		body: string,
		event: string,
		delivery = randomUUID(),
		secret = providers.github.secret,
	) => ({
		"x-github-event": event,
		"x-github-delivery": delivery,
		"x-hub-signature-256": `sha256=${hmacSha256(secret, body)}`,
	});

	describe("GitHub", () => {
		it("deploys every autoDeploy service on the pushed repo and branch, and audits with the delivery id", async () => {
			const body = ghPush();
			const delivery = randomUUID();
			const reply = await hook(providers.github.id, ghHeaders(body, "push", delivery), body);
			expect(reply).toEqual({ status: 200, body: { status: "processed", triggered: 2 } });
			// "auto" and "auto2" match (repo URLs compare case-insensitively without .git); the others are
			// a different branch, a different repo, autoDeploy off, or stopped.
			expect(deployed("deploy")).toEqual(ids("auto", "auto2"));
			for (const call of rec.calls) {
				expect(call).toMatchObject({
					op: "deploy",
					trigger: {
						type: "webhook",
						providerId: providers.github.id,
						deliveryId: delivery,
						commit: SHA,
					},
				});
			}
			const audit = await owner.caller.audit.list({ action: "webhook.deploy" });
			const entry = audit.items.find((a) => a.resourceId === services.auto);
			expect(entry).toMatchObject({
				actorType: "system",
				actorLabel: "webhook:github",
				resourceType: "service",
			});
			expect(entry?.metadata).toMatchObject({ deliveryId: delivery, commit: SHA, branch: "main" });
		});

		it("treats a replayed delivery id as a no-op that still answers 200", async () => {
			const body = ghPush();
			const delivery = randomUUID();
			const first = await hook(providers.github.id, ghHeaders(body, "push", delivery), body);
			const again = await hook(providers.github.id, ghHeaders(body, "push", delivery), body);
			expect(first.body.status).toBe("processed");
			expect(again).toEqual({ status: 200, body: { status: "duplicate" } });
			expect(rec.calls).toHaveLength(2);
			const rows = await h.db.db
				.select()
				.from(webhookDelivery)
				.where(eq(webhookDelivery.deliveryId, delivery));
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ status: "processed", event: "push" });
		});

		it("does not run an identical payload again under a new delivery id within 24 hours", async () => {
			const body = ghPush({ after: SHA2, nonce: "replay-me" });
			const first = await hook(providers.github.id, ghHeaders(body, "push"), body);
			const replay = await hook(providers.github.id, ghHeaders(body, "push", randomUUID()), body);
			expect(first.body.status).toBe("processed");
			expect(replay).toEqual({ status: 200, body: { status: "duplicate" } });
			expect(rec.calls).toHaveLength(2);

			// The same event name and body from another provider is its own delivery.
			const sameBody = await hook(
				providers.generic.id,
				{
					"x-github-event": "push",
					"x-github-delivery": randomUUID(),
					"x-webhook-token": providers.generic.secret,
				},
				body,
			);
			expect(sameBody.status).toBe(200);
			expect(sameBody.body.status).not.toBe("duplicate");

			// After the window the payload is accepted again.
			await h.db.db
				.update(webhookDelivery)
				.set({ receivedAt: new Date(Date.now() - 25 * 3_600_000) })
				.where(eq(webhookDelivery.gitProviderId, providers.github.id));
			const later = await hook(providers.github.id, ghHeaders(body, "push", randomUUID()), body);
			expect(later.body.status).toBe("processed");
		});

		it("handles concurrent identical deliveries exactly once", async () => {
			const body = ghPush({ after: SHA2 });
			const delivery = randomUUID();
			const replies = await Promise.all(
				Array.from({ length: 5 }, () =>
					hook(providers.github.id, ghHeaders(body, "push", delivery), body),
				),
			);
			expect(replies.filter((r) => r.body.status === "processed")).toHaveLength(1);
			expect(replies.filter((r) => r.body.status === "duplicate")).toHaveLength(4);
			expect(rec.calls).toHaveLength(2);
		});

		it("rejects a wrong secret, a missing header and a tampered body without side effects", async () => {
			const body = ghPush();
			const before = await h.db.db.select().from(webhookDelivery);
			const wrong = await hook(
				providers.github.id,
				ghHeaders(body, "push", randomUUID(), "not-the-secret"),
				body,
			);
			const { "x-hub-signature-256": _drop, ...unsigned } = ghHeaders(body, "push");
			const missing = await hook(providers.github.id, unsigned, body);
			const tampered = await hook(
				providers.github.id,
				ghHeaders(body, "push"),
				ghPush({ after: SHA2 }),
			);
			const malformed = await hook(
				providers.github.id,
				{
					...ghHeaders(body, "push"),
					"x-hub-signature-256": hmacSha256(providers.github.secret, body),
				},
				body,
			);
			for (const r of [wrong, missing, tampered, malformed]) {
				expect(r).toEqual({ status: 401, body: { error: "Unauthorized" } });
			}
			expect(rec.calls).toEqual([]);
			expect(await h.db.db.select().from(webhookDelivery)).toHaveLength(before.length);
		});

		it("answers an unknown or malformed provider id exactly like a bad signature", async () => {
			const body = ghPush();
			const bad = await hook(providers.github.id, ghHeaders(body, "push", randomUUID(), "x"), body);
			for (const id of ["gpr_doesnotexist0000", "x", "..%2F..", "a".repeat(80)]) {
				expect(await hook(id, ghHeaders(body, "push"), body)).toEqual(bad);
			}
			expect(rec.calls).toEqual([]);
		});

		it("does not accept another provider's secret", async () => {
			const body = ghPush();
			const reply = await hook(
				providers.github.id,
				ghHeaders(body, "push", randomUUID(), providers.gitea.secret),
				body,
			);
			expect(reply.status).toBe(401);
		});

		it("rejects oversized bodies before doing any work, by Content-Length and by streaming", async () => {
			const huge = "x".repeat(MAX_WEBHOOK_BYTES + 1);
			const declared = await hook(providers.github.id, ghHeaders(huge, "push"), huge);
			expect(declared).toEqual({ status: 413, body: { error: "Request body too large" } });
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					const chunk = new Uint8Array(64 * 1024).fill(120);
					for (let i = 0; i < 17; i++) controller.enqueue(chunk);
					controller.close();
				},
			});
			// undici requires `duplex: "half"` for streamed request bodies.
			const init = { method: "POST", body: stream, duplex: "half" } as RequestInit;
			const res = await h.app.request(`/hooks/git/${providers.github.id}`, init);
			expect(res.status).toBe(413);
			expect(rec.calls).toEqual([]);
		});

		it("answers 400 for a correctly signed body that is not the expected JSON", async () => {
			const notJson = "payload=%7B%7D";
			const reply = await hook(providers.github.id, ghHeaders(notJson, "push"), notJson);
			expect(reply).toEqual({ status: 400, body: { error: "Invalid payload" } });
			const wrongShape = JSON.stringify({ ref: 5 });
			expect(
				(await hook(providers.github.id, ghHeaders(wrongShape, "push"), wrongShape)).status,
			).toBe(400);
			expect(rec.calls).toEqual([]);
		});

		it("ignores ping, tag pushes, branch deletions, other branches, other repos and unknown events", async () => {
			const cases: [string, string][] = [
				["ping", JSON.stringify({ zen: "hi" })],
				["push", ghPush({ ref: "refs/tags/v1.0.0" })],
				["push", ghPush({ deleted: true, after: "0".repeat(40) })],
				["push", ghPush({ ref: "refs/heads/unrelated" })],
				["push", ghPush({ repository: { clone_url: "https://github.com/acme/unknown.git" } })],
				["issues", JSON.stringify({ action: "opened" })],
			];
			for (const [event, body] of cases) {
				const reply = await hook(providers.github.id, ghHeaders(body, event), body);
				expect(reply.body, `${event} ${body.slice(0, 40)}`).toMatchObject({ status: "ignored" });
			}
			expect(rec.calls).toEqual([]);
		});

		it("deploys a push to a non-default branch only to services tracking it", async () => {
			const body = ghPush({ ref: "refs/heads/develop" });
			await hook(providers.github.id, ghHeaders(body, "push"), body);
			expect(deployed("deploy")).toEqual(ids("develop"));
		});

		it("keeps going when one service fails and records the delivery as failed", async () => {
			rec.failFor.add(services.auto ?? "");
			const body = ghPush({ after: SHA2 });
			const delivery = randomUUID();
			const reply = await hook(providers.github.id, ghHeaders(body, "push", delivery), body);
			expect(reply).toEqual({ status: 200, body: { status: "failed", triggered: 1 } });
			expect(deployed("deploy")).toEqual(ids("auto2"));
			const row = (
				await h.db.db.select().from(webhookDelivery).where(eq(webhookDelivery.deliveryId, delivery))
			)[0];
			expect(row).toMatchObject({ status: "failed", error: "1 action(s) failed" });
		});

		it("answers 503 and forgets the delivery while the engine is not wired, so the retry is processed", async () => {
			setDeployEngine(null);
			const body = ghPush({ after: SHA });
			const delivery = randomUUID();
			const early = await hook(providers.github.id, ghHeaders(body, "push", delivery), body);
			expect(early).toEqual({ status: 503, body: { error: "Service unavailable" } });
			expect(
				await h.db.db
					.select()
					.from(webhookDelivery)
					.where(eq(webhookDelivery.deliveryId, delivery)),
			).toEqual([]);
			setDeployEngine(rec.engine);
			const retry = await hook(providers.github.id, ghHeaders(body, "push", delivery), body);
			expect(retry.body).toMatchObject({ status: "processed", triggered: 2 });
		});

		it("never touches another organization's services even if their spec names this provider", async () => {
			const orgB = await h.createOrg("Intruder");
			const boss = await h.addUser(orgB, "owner");
			const nodeB = await h.addNode(orgB);
			const own = await boss.caller.gitProvider.create({ name: "own", kind: "github", token: "t" });
			const project = await boss.caller.project.create({ name: "B" });
			const env = await boss.caller.environment.create({ projectId: project.id, name: "Prod" });
			const svc = await boss.caller.service.create({
				environmentId: env.id,
				name: "hijack",
				spec: sampleSpec(nodeB, {
					source: {
						type: "git",
						repoUrl: "https://github.com/acme/web.git",
						ref: "main",
						gitProviderId: own.id,
					},
				}),
			});
			await boss.caller.service.setTriggers({
				id: svc.id,
				autoDeploy: true,
				previewsEnabled: false,
			});
			await h.db.db.execute(
				sql`update service set spec = jsonb_set(spec, '{source,gitProviderId}', to_jsonb(${providers.github.id}::text)) where id = ${svc.id}`,
			);
			const body = ghPush();
			await hook(providers.github.id, ghHeaders(body, "push"), body);
			expect(rec.calls.map((c) => c.serviceId)).not.toContain(svc.id);
			expect(deployed("deploy")).toEqual(ids("auto", "auto2"));
		});

		it("deploys previews for same-repo pull requests and updates them on new commits", async () => {
			const opened = ghPr("opened");
			const delivery = randomUUID();
			const reply = await hook(
				providers.github.id,
				ghHeaders(opened, "pull_request", delivery),
				opened,
			);
			expect(reply.body).toEqual({ status: "processed", triggered: 1 });
			expect(rec.calls).toEqual([
				{
					op: "deployPreview",
					serviceId: services.preview,
					pullRequest: 7,
					ref: "feature-x",
					commit: SHA2,
					trigger: {
						type: "preview",
						providerId: providers.github.id,
						deliveryId: delivery,
						commit: SHA2,
					},
				},
			]);
			for (const action of ["synchronize", "reopened"]) {
				const body = ghPr(action);
				await hook(providers.github.id, ghHeaders(body, "pull_request"), body);
			}
			expect(deployed("deployPreview")).toEqual(ids("preview", "preview", "preview"));
			const audit = await owner.caller.audit.list({ action: "webhook.preview_deploy" });
			expect(audit.items[0]?.metadata).toMatchObject({ pullRequest: 7, commit: SHA2 });
		});

		it("never builds pull requests from forks, and ignores non-code actions", async () => {
			const fork = ghPr("opened", { head: { repo: { full_name: "mallory/web" } } });
			const forkReply = await hook(providers.github.id, ghHeaders(fork, "pull_request"), fork);
			expect(forkReply.body).toMatchObject({ status: "ignored" });
			const deletedFork = ghPr("opened", { head: { repo: null } });
			expect(
				(await hook(providers.github.id, ghHeaders(deletedFork, "pull_request"), deletedFork)).body,
			).toMatchObject({
				status: "ignored",
			});
			const labeled = ghPr("labeled");
			expect(
				(await hook(providers.github.id, ghHeaders(labeled, "pull_request"), labeled)).body,
			).toMatchObject({
				status: "ignored",
			});
			expect(rec.calls).toEqual([]);
		});

		it("removes the preview when the pull request closes, including when previews were switched off since", async () => {
			const closed = ghPr("closed", { number: 9 });
			await hook(providers.github.id, ghHeaders(closed, "pull_request"), closed);
			expect(rec.calls).toEqual([
				{ op: "removePreview", serviceId: services.preview, pullRequest: 9 },
			]);

			// "off" has previews disabled but an existing preview child for PR 12.
			const parent = await owner.caller.service.get({ id: services.off ?? "" });
			await h.db.db.insert(service).values({
				id: "svc_previewchild12345",
				organizationId: orgId,
				environmentId: envId,
				name: "off-pr12",
				spec: parent.spec,
				nodeId,
				previewOfId: parent.id,
				previewNumber: 12,
			});
			rec.calls.length = 0;
			const closed12 = ghPr("closed", { number: 12 });
			await hook(providers.github.id, ghHeaders(closed12, "pull_request"), closed12);
			expect(deployed("removePreview")).toEqual(ids("preview", "off"));
			const audit = await owner.caller.audit.list({ action: "webhook.preview_remove" });
			expect(audit.items.length).toBeGreaterThanOrEqual(3);
		});

		it("does not auto deploy preview services created by the engine", async () => {
			const body = ghPush();
			await hook(providers.github.id, ghHeaders(body, "push"), body);
			expect(rec.calls.map((c) => c.serviceId)).not.toContain("svc_previewchild12345");
		});
	});

	// ---- GitLab ---------------------------------------------------------------------------

	describe("GitLab", () => {
		const project = {
			git_http_url: "https://gitlab.com/acme/web.git",
			web_url: "https://gitlab.com/acme/web",
		};
		const push = JSON.stringify({ ref: "refs/heads/main", checkout_sha: SHA, project });
		const mr = (action: string, extra: Record<string, unknown> = {}, sameProject = true) =>
			JSON.stringify({
				project,
				object_attributes: {
					action,
					iid: 3,
					source_branch: "feat",
					target_branch: "main",
					source_project_id: 1,
					target_project_id: sameProject ? 1 : 2,
					last_commit: { id: SHA2 },
					...extra,
				},
			});
		const headers = (event: string, token = providers.gitlab.secret, uuid = randomUUID()) => ({
			"x-gitlab-event": event,
			"x-gitlab-token": token,
			"x-gitlab-event-uuid": uuid,
		});

		it("verifies the secret token and deploys on push", async () => {
			const uuid = randomUUID();
			const reply = await hook(providers.gitlab.id, headers("Push Hook", undefined, uuid), push);
			expect(reply.body).toEqual({ status: "processed", triggered: 1 });
			expect(rec.calls).toEqual([
				{
					op: "deploy",
					serviceId: services.gl,
					trigger: {
						type: "webhook",
						providerId: providers.gitlab.id,
						deliveryId: uuid,
						commit: SHA,
					},
				},
			]);
		});

		it("rejects wrong, empty and missing tokens", async () => {
			expect((await hook(providers.gitlab.id, headers("Push Hook", "wrong"), push)).status).toBe(
				401,
			);
			expect((await hook(providers.gitlab.id, headers("Push Hook", ""), push)).status).toBe(401);
			const { "x-gitlab-token": _t, ...noToken } = headers("Push Hook");
			expect((await hook(providers.gitlab.id, noToken, push)).status).toBe(401);
			expect(
				(await hook(providers.gitlab.id, headers("Push Hook", providers.github.secret), push))
					.status,
			).toBe(401);
			expect(rec.calls).toEqual([]);
		});

		it("deduplicates on the body hash when no event uuid header is sent", async () => {
			const { "x-gitlab-event-uuid": _u, ...bare } = headers("Push Hook");
			const body = unique(push);
			expect((await hook(providers.gitlab.id, bare, body)).body.status).toBe("processed");
			expect((await hook(providers.gitlab.id, bare, body)).body.status).toBe("duplicate");
			expect(rec.calls).toHaveLength(1);
		});

		it("handles merge request open, code update, title update, fork and merge", async () => {
			const send = (body: string) => hook(providers.gitlab.id, headers("Merge Request Hook"), body);
			expect((await send(mr("open"))).body).toMatchObject({ status: "processed" });
			expect((await send(mr("update", { oldrev: SHA }))).body).toMatchObject({
				status: "processed",
			});
			expect((await send(mr("update"))).body).toMatchObject({ status: "ignored" });
			expect((await send(mr("open", {}, false))).body).toMatchObject({ status: "ignored" });
			expect((await send(mr("merge"))).body).toMatchObject({ status: "processed" });
			expect(rec.calls.map((c) => c.op)).toEqual([
				"deployPreview",
				"deployPreview",
				"removePreview",
			]);
			expect(rec.calls[0]).toMatchObject({ pullRequest: 3, ref: "feat", commit: SHA2 });
		});
	});

	// ---- Gitea ----------------------------------------------------------------------------

	describe("Gitea", () => {
		const repository = {
			clone_url: "https://gitea.example.com/acme/web.git",
			html_url: "https://gitea.example.com/acme/web",
			full_name: "acme/web",
		};
		const push = JSON.stringify({ ref: "refs/heads/main", after: SHA, repository });
		const pr = (action: string) =>
			JSON.stringify({
				action,
				number: 4,
				pull_request: {
					head: { ref: "topic", sha: SHA2, repo: { full_name: "acme/web" } },
					base: { ref: "main", repo: { full_name: "acme/web" } },
				},
				repository,
			});

		it("accepts the bare-hex X-Gitea-Signature and the prefixed X-Hub-Signature-256", async () => {
			const secret = providers.gitea.secret;
			const a = await hook(
				providers.gitea.id,
				{
					"x-gitea-event": "push",
					"x-gitea-delivery": randomUUID(),
					"x-gitea-signature": hmacSha256(secret, push),
				},
				push,
			);
			const second = unique(push);
			const b = await hook(
				providers.gitea.id,
				{
					"x-gitea-event": "push",
					"x-gitea-delivery": randomUUID(),
					"x-hub-signature-256": `sha256=${hmacSha256(secret, second)}`,
				},
				second,
			);
			expect(a.body.status).toBe("processed");
			expect(b.body.status).toBe("processed");
			expect(deployed("deploy")).toEqual(ids("gt", "gt"));
		});

		it("rejects bad, missing and tampered signatures", async () => {
			const secret = providers.gitea.secret;
			const base = { "x-gitea-event": "push", "x-gitea-delivery": randomUUID() };
			expect(
				(
					await hook(
						providers.gitea.id,
						{ ...base, "x-gitea-signature": hmacSha256("nope", push) },
						push,
					)
				).status,
			).toBe(401);
			expect((await hook(providers.gitea.id, base, push)).status).toBe(401);
			expect(
				(
					await hook(
						providers.gitea.id,
						{ ...base, "x-gitea-signature": hmacSha256(secret, push) },
						push.replace(SHA, SHA2),
					)
				).status,
			).toBe(401);
			expect(rec.calls).toEqual([]);
		});

		it("treats the 'synchronized' action as a code update", async () => {
			const secret = providers.gitea.secret;
			for (const action of ["opened", "synchronized"]) {
				const body = pr(action);
				await hook(
					providers.gitea.id,
					{
						"x-gitea-event": "pull_request",
						"x-gitea-delivery": randomUUID(),
						"x-gitea-signature": hmacSha256(secret, body),
					},
					body,
				);
			}
			expect(rec.calls.map((c) => c.op)).toEqual(["deployPreview", "deployPreview"]);
		});
	});

	// ---- Bitbucket ------------------------------------------------------------------------

	describe("Bitbucket", () => {
		const repository = {
			full_name: "acme/web",
			links: { html: { href: "https://bitbucket.org/acme/web" } },
		};
		const push = JSON.stringify({
			push: {
				changes: [
					{ new: { type: "branch", name: "main", target: { hash: SHA } } },
					{ new: { type: "tag", name: "v1" } },
					{ new: null },
				],
			},
			repository,
		});
		const pr = JSON.stringify({
			pullrequest: {
				id: 21,
				source: {
					branch: { name: "work" },
					commit: { hash: SHA2 },
					repository: { full_name: "acme/web" },
				},
				destination: { branch: { name: "main" }, repository: { full_name: "acme/web" } },
			},
			repository,
		});
		const signed = (body: string, event: string, secret = providers.bitbucket.secret) => ({
			"x-event-key": event,
			"x-request-uuid": randomUUID(),
			"x-hub-signature": `sha256=${hmacSha256(secret, body)}`,
		});

		it("verifies the HMAC and deploys on a branch push", async () => {
			const reply = await hook(providers.bitbucket.id, signed(push, "repo:push"), push);
			expect(reply.body).toEqual({ status: "processed", triggered: 1 });
			expect(rec.calls[0]).toMatchObject({
				op: "deploy",
				serviceId: services.bb,
				trigger: { type: "webhook", commit: SHA },
			});
		});

		it("also accepts the shared token header and rejects anything else", async () => {
			const token = {
				"x-event-key": "repo:push",
				"x-request-uuid": randomUUID(),
				"x-webhook-token": providers.bitbucket.secret,
			};
			expect((await hook(providers.bitbucket.id, token, push)).status).toBe(200);
			expect(
				(
					await hook(
						providers.bitbucket.id,
						{ ...token, "x-webhook-token": "x", "x-request-uuid": randomUUID() },
						push,
					)
				).status,
			).toBe(401);
			expect(
				(await hook(providers.bitbucket.id, signed(push, "repo:push", "wrong"), push)).status,
			).toBe(401);
		});

		it("creates and removes previews from pull request events", async () => {
			await hook(providers.bitbucket.id, signed(pr, "pullrequest:created"), pr);
			await hook(providers.bitbucket.id, signed(pr, "pullrequest:fulfilled"), pr);
			expect(rec.calls).toMatchObject([
				{ op: "deployPreview", pullRequest: 21, ref: "work", commit: SHA2 },
				{ op: "removePreview", pullRequest: 21 },
			]);
		});
	});

	// ---- Generic --------------------------------------------------------------------------

	describe("generic", () => {
		const repository = { clone_url: "https://generic.example.com/acme/web.git" };
		const push = JSON.stringify({ ref: "refs/heads/main", after: SHA, repository });

		it("accepts a GitHub-style HMAC or the token header", async () => {
			const secret = providers.generic.secret;
			const hmac = await hook(
				providers.generic.id,
				{
					"x-github-event": "push",
					"x-github-delivery": randomUUID(),
					"x-hub-signature-256": `sha256=${hmacSha256(secret, push)}`,
				},
				push,
			);
			const token = await hook(
				providers.generic.id,
				{ "x-github-event": "push", "x-github-delivery": randomUUID(), "x-webhook-token": secret },
				unique(push),
			);
			expect([hmac.status, token.status]).toEqual([200, 200]);
			expect(deployed("deploy")).toEqual(ids("gn", "gn"));
			const bad = await hook(
				providers.generic.id,
				{ "x-github-event": "push", "x-webhook-token": "no" },
				push,
			);
			expect(bad.status).toBe(401);
		});
	});

	// ---- Watch paths ----------------------------------------------------------------------

	describe("watch paths", () => {
		const WATCH = ["src/**", "package.json"];
		let watched: string;
		let plain: string;
		let onlyWatched: string;
		let glWatched: string;
		let bbWatched: string;

		async function watchService(
			name: string,
			providerId: string,
			repoUrl: string,
			watchPaths?: string[],
		): Promise<string> {
			const svc = await owner.caller.service.create({
				environmentId: envId,
				name,
				spec: sampleSpec(nodeId, {
					source: {
						type: "git",
						repoUrl,
						ref: "main",
						gitProviderId: providerId,
						...(watchPaths ? { watchPaths } : {}),
					},
				}),
			});
			await owner.caller.service.setTriggers({
				id: svc.id,
				autoDeploy: true,
				previewsEnabled: false,
			});
			return svc.id;
		}

		beforeAll(async () => {
			const gh = providers.github.id;
			watched = await watchService("w-watched", gh, "https://github.com/acme/watch.git", WATCH);
			plain = await watchService("w-plain", gh, "https://github.com/acme/watch.git");
			onlyWatched = await watchService(
				"w-only",
				gh,
				"https://github.com/acme/watch-only.git",
				WATCH,
			);
			glWatched = await watchService(
				"w-gl",
				providers.gitlab.id,
				"https://gitlab.com/acme/watch.git",
				WATCH,
			);
			bbWatched = await watchService(
				"w-bb",
				providers.bitbucket.id,
				"https://bitbucket.org/acme/watch.git",
				WATCH,
			);
		});

		const watchPush = (repo: string, over: Record<string, unknown> = {}) =>
			ghPush({
				repository: {
					clone_url: `https://github.com/acme/${repo}.git`,
					html_url: `https://github.com/acme/${repo}`,
					full_name: `acme/${repo}`,
				},
				...over,
			});
		const send = (body: string, delivery = randomUUID()) =>
			hook(providers.github.id, ghHeaders(body, "push", delivery), body);
		const commit = (files: { added?: string[]; modified?: string[]; removed?: string[] }) => ({
			id: SHA,
			added: [],
			modified: [],
			removed: [],
			...files,
		});
		const auditFor = async (
			action: "webhook.deploy" | "webhook.skipped",
			serviceId: string,
			deliveryId: string,
		) =>
			(await owner.caller.audit.list({ action, limit: 100 })).items.find(
				(a) => a.resourceId === serviceId && a.metadata?.deliveryId === deliveryId,
			);

		it("deploys watched and unwatched services when a changed file matches", async () => {
			const reply = await send(
				watchPush("watch", { commits: [commit({ modified: ["src/app/main.ts"] })] }),
			);
			expect(reply.body).toEqual({ status: "processed", triggered: 2 });
			expect(deployed("deploy")).toEqual([watched, plain].sort());
		});

		it("skips a watched service, audits it without file names, and still deploys unwatched ones", async () => {
			const delivery = randomUUID();
			const reply = await send(
				watchPush("watch", {
					commits: [commit({ modified: ["docs/secret-plan.md"], added: ["README.md"] })],
				}),
				delivery,
			);
			expect(reply.body).toEqual({ status: "processed", triggered: 1 });
			expect(deployed("deploy")).toEqual([plain]);
			const skipped = await auditFor("webhook.skipped", watched, delivery);
			expect(skipped).toMatchObject({ actorType: "system", actorLabel: "webhook:github" });
			expect(skipped?.metadata).toEqual({
				deliveryId: delivery,
				gitProviderId: providers.github.id,
				branch: "main",
				commit: SHA,
				reason: "no-watch-path-match",
				fileCount: 2,
			});
			expect(JSON.stringify(skipped)).not.toContain("secret-plan");
			expect(await auditFor("webhook.deploy", watched, delivery)).toBeUndefined();
		});

		it("finishes ignored with nothing triggered when every candidate was skipped", async () => {
			const reply = await send(
				watchPush("watch-only", { commits: [commit({ modified: ["docs/a.md"] })] }),
			);
			expect(reply.body).toEqual({ status: "ignored", triggered: 0 });
			expect(rec.calls).toEqual([]);
		});

		it("counts files removed by a push as changes", async () => {
			const reply = await send(
				watchPush("watch-only", { commits: [commit({ removed: ["src/old.ts"] })] }),
			);
			expect(reply.body).toEqual({ status: "processed", triggered: 1 });
			expect(deployed("deploy")).toEqual([onlyWatched]);
		});

		it("unions files across commits and uses head_commit when commits are missing", async () => {
			const split = await send(
				watchPush("watch-only", {
					commits: [commit({ modified: ["docs/a.md"] }), commit({ added: ["package.json"] })],
				}),
			);
			expect(split.body).toEqual({ status: "processed", triggered: 1 });
			const head = await send(
				watchPush("watch-only", { head_commit: commit({ modified: ["docs/a.md"] }) }),
			);
			expect(head.body).toEqual({ status: "ignored", triggered: 0 });
		});

		it("fails open and records it when the payload has no file list", async () => {
			const delivery = randomUUID();
			const reply = await send(watchPush("watch-only"), delivery);
			expect(reply.body).toEqual({ status: "processed", triggered: 1 });
			const entry = await auditFor("webhook.deploy", onlyWatched, delivery);
			expect(entry?.metadata).toMatchObject({ watchPaths: "unknown-files" });
		});

		it("does not flag unknown files for services without watch paths", async () => {
			const delivery = randomUUID();
			await send(watchPush("watch"), delivery);
			const entry = await auditFor("webhook.deploy", plain, delivery);
			expect(entry?.metadata).not.toHaveProperty("watchPaths");
		});

		it("treats a file list over the cap as unknown, never as no match", async () => {
			const files = Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, i) => `docs/f${i}.md`);
			const reply = await send(watchPush("watch-only", { commits: [commit({ added: files })] }));
			expect(reply.body).toEqual({ status: "processed", triggered: 1 });
		});

		it("treats long commit lists (truncated by the provider) as unknown, ignoring non-string entries", async () => {
			const many = Array.from({ length: 20 }, () => commit({ modified: ["docs/a.md"] }));
			const truncated = await send(watchPush("watch-only", { commits: many }));
			expect(truncated.body).toEqual({ status: "processed", triggered: 1 });
			const junk = await send(
				watchPush("watch-only", {
					commits: [commit({ modified: ["docs/a.md"] }), { modified: [1, null, { a: 1 }] }],
				}),
			);
			expect(junk.body).toEqual({ status: "ignored", triggered: 0 });
		});

		describe("GitLab", () => {
			const project = {
				git_http_url: "https://gitlab.com/acme/watch.git",
				web_url: "https://gitlab.com/acme/watch",
			};
			const push = (over: Record<string, unknown>) =>
				JSON.stringify({ ref: "refs/heads/main", checkout_sha: SHA, project, ...over });
			const sendGl = (body: string) =>
				hook(
					providers.gitlab.id,
					{
						"x-gitlab-event": "Push Hook",
						"x-gitlab-token": providers.gitlab.secret,
						"x-gitlab-event-uuid": randomUUID(),
					},
					body,
				);

			it("matches, skips, and fails open when commits are truncated", async () => {
				const match = await sendGl(
					push({ total_commits_count: 1, commits: [{ id: SHA, modified: ["src/x.ts"] }] }),
				);
				expect(match.body).toEqual({ status: "processed", triggered: 1 });
				expect(deployed("deploy")).toEqual([glWatched]);

				rec = recordingEngine();
				setDeployEngine(rec.engine);
				const miss = await sendGl(
					push({ total_commits_count: 1, commits: [{ id: SHA, modified: ["docs/x.md"] }] }),
				);
				expect(miss.body).toEqual({ status: "ignored", triggered: 0 });
				expect(rec.calls).toEqual([]);

				const truncated = await sendGl(
					push({ total_commits_count: 45, commits: [{ id: SHA, modified: ["docs/x.md"] }] }),
				);
				expect(truncated.body).toEqual({ status: "processed", triggered: 1 });
			});
		});

		describe("Bitbucket", () => {
			it("has no file lists, so a watched service always deploys", async () => {
				const body = JSON.stringify({
					push: { changes: [{ new: { type: "branch", name: "main", target: { hash: SHA } } }] },
					repository: {
						full_name: "acme/watch",
						links: { html: { href: "https://bitbucket.org/acme/watch" } },
					},
				});
				const reply = await hook(
					providers.bitbucket.id,
					{
						"x-event-key": "repo:push",
						"x-request-uuid": randomUUID(),
						"x-hub-signature": `sha256=${hmacSha256(providers.bitbucket.secret, body)}`,
					},
					body,
				);
				expect(reply.body).toEqual({ status: "processed", triggered: 1 });
				expect(deployed("deploy")).toEqual([bbWatched]);
			});
		});
	});

	// ---- Wiring ---------------------------------------------------------------------------

	describe("wiring", () => {
		it("mounts every registered webhook route, and /hooks/ never falls back to the SPA", async () => {
			const mounted = h.app.routes.map((r) => `${r.method} ${r.path}`);
			for (const route of WEBHOOK_ROUTES) {
				expect(mounted, `${route.method} ${route.path}`).toContain(`${route.method} ${route.path}`);
			}
			const get = await h.app.request(`/hooks/git/${providers.github.id}`);
			expect(get.status).toBe(404);
			expect(get.headers.get("content-type")).toContain("application/json");
		});

		it("lists deliveries newest first without payload data, scoped to the organization", async () => {
			const list = await owner.caller.webhook.deliveries({
				gitProviderId: providers.github.id,
				limit: 3,
			});
			expect(list.items).toHaveLength(3);
			expect(list.nextCursor).not.toBeNull();
			expect(Object.keys(list.items[0] ?? {}).sort()).toEqual(
				["deliveryId", "error", "event", "id", "receivedAt", "status"].sort(),
			);
			const next = await owner.caller.webhook.deliveries({
				gitProviderId: providers.github.id,
				limit: 3,
				cursor: list.nextCursor ?? "",
			});
			expect(next.items[0]?.id).not.toBe(list.items[0]?.id);
		});

		it("rate limits per client address", async () => {
			for (let i = 0; i < 300; i++)
				h.deps.limiter.hit("hook:ip:unknown", { max: 300, windowSec: 60 });
			const reply = await hook(providers.github.id, {}, "{}");
			expect(reply.status).toBe(429);
		});
	});
});
