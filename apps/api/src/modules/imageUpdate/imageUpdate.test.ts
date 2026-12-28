import { node, serviceImageCheck } from "@wcws/db";
import { AppError, type ImageCheckResult } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import {
	closeWorld,
	createService,
	createWorld,
	gitSource,
	until,
	type World,
	waitForDeployment,
} from "../deploy/testing";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { ImageUpdateScheduler } from "./scheduler";

const NEW = `sha256:${"1".repeat(64)}`;
const OLD = `sha256:${"2".repeat(64)}`;
const HOUR_MS = 3_600_000;

describe("image update checks", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let viewer: Actor;
	let outsider: Actor;
	let orgId: string;
	let envId: string;
	let nodeId: string;
	let oldAgentNodeId: string;
	let k8sNodeId: string;
	let counter = 0;
	/** What the fake agent answers to `image.check`; a test sets it before it checks. */
	let answer: ImageCheckResult | AppError;

	const newest: ImageCheckResult = { localDigests: [OLD], remoteDigest: NEW, sourceLabel: null };

	const mkService = async (image: string, over: Record<string, unknown> = {}, onNode = nodeId) => {
		const created = await owner.caller.service.create({
			environmentId: envId,
			name: `svc-${++counter}`,
			spec: sampleSpec(onNode, { source: { type: "image", image }, ...over }),
		});
		return created.id;
	};

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Images");
		owner = await h.addUser(orgId, "owner");
		viewer = await h.addUser(orgId, "viewer");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		nodeId = await h.addNode(orgId);
		oldAgentNodeId = await h.addNode(orgId, "old-agent");
		k8sNodeId = await h.addNode(orgId, "kube");
		await h.db.db
			.update(node)
			.set({ capabilities: ["deploy", "imageCheck"] })
			.where(eq(node.id, nodeId));
		await h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, oldAgentNodeId));
		await h.db.db
			.update(node)
			.set({ runtime: "kubernetes", capabilities: ["deploy"] })
			.where(eq(node.id, k8sNodeId));
		const project = await owner.caller.project.create({ name: "Storefront" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
		hub = new FakeHub().setOnline(nodeId).setOnline(oldAgentNodeId).setOnline(k8sNodeId);
		hub.handle("image.check", () => {
			if (answer instanceof AppError) throw answer;
			return answer;
		});
		installHub(hub);
		setDeployEngine(new RecordingEngine(h.db.db));
	});
	afterAll(async () => {
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});
	beforeEach(() => {
		answer = newest;
		hub.calls.length = 0;
	});

	it("says an update is available when the registry serves a digest the node does not hold, and stores it", async () => {
		const id = await mkService("nginx:1.27.2");

		const view = await owner.caller.service.checkImageUpdate({ id });

		expect(view).toMatchObject({
			state: "available",
			image: "nginx:1.27.2",
			tag: "pinned",
			message: null,
		});
		expect(Date.now() - Date.parse(view.checkedAt ?? "")).toBeLessThan(10_000);
		const call = hub.callsOf("image.check")[0];
		expect(call?.nodeId).toBe(nodeId);
		expect(call?.op).toMatchObject({
			kind: "image.check",
			image: "nginx:1.27.2",
			ref: { workloadId: id },
		});
		expect(call?.op).not.toHaveProperty("pullAuth");

		const got = await viewer.caller.service.get({ id });
		expect(got.imageUpdate).toEqual(view);
		const listed = (await viewer.caller.service.list({ limit: 50 })).items.find((s) => s.id === id);
		expect(listed?.imageUpdate).toEqual(view);
	});

	it("says current when the node holds the digest the registry serves, and links the releases page", async () => {
		const id = await mkService("ghcr.io/acme/web:latest");
		answer = {
			localDigests: [OLD, NEW],
			remoteDigest: NEW,
			sourceLabel: "https://github.com/acme/web",
		};

		const view = await owner.caller.service.checkImageUpdate({ id });

		expect(view).toMatchObject({
			state: "current",
			tag: "moving",
			releaseNotesUrl: "https://github.com/acme/web/releases",
		});
	});

	it("does not offer release notes for a source label on a registry other than ghcr.io or Docker Hub", async () => {
		const id = await mkService("quay.io/acme/web:3");
		answer = { ...newest, sourceLabel: "https://github.com/acme/web" };

		expect((await owner.caller.service.checkImageUpdate({ id })).releaseNotesUrl).toBeNull();
	});

	it("says it cannot compare when the node has no registry digest for the image", async () => {
		const id = await mkService("nginx:1.27.2");
		answer = { ...newest, localDigests: [] };

		const view = await owner.caller.service.checkImageUpdate({ id });

		expect(view.state).toBe("unknown");
		expect(view.message).toMatch(/no registry digest/);
	});

	it("keeps a failed check as the answer, with the node's words, and replaces it by the next check", async () => {
		const id = await mkService("nginx:1.27.2");
		answer = new AppError("RATE_LIMITED", "The registry is limiting requests. Try again later.");

		const failed = await owner.caller.service.checkImageUpdate({ id });
		expect(failed).toMatchObject({
			state: "failed",
			message: "The registry is limiting requests. Try again later.",
		});
		expect((await owner.caller.service.get({ id })).imageUpdate?.state).toBe("failed");

		answer = newest;
		expect((await owner.caller.service.checkImageUpdate({ id })).state).toBe("available");
		expect(
			await h.db.db.select().from(serviceImageCheck).where(eq(serviceImageCheck.serviceId, id)),
		).toHaveLength(1);
	});

	it("says the server is offline without sending anything", async () => {
		const id = await mkService("nginx:1.27.2");
		hub.setOnline(nodeId, false);
		try {
			const view = await owner.caller.service.checkImageUpdate({ id });
			expect(view).toMatchObject({ state: "failed", message: expect.stringMatching(/offline/) });
			expect(hub.callsOf("image.check")).toHaveLength(0);
		} finally {
			hub.setOnline(nodeId);
		}
	});

	it("sends the saved registry credentials for the image's registry and never returns them", async () => {
		const reg = await owner.caller.registry.create({
			name: "private",
			host: "registry.example.com",
			username: "bot",
			password: "hunter2-hunter2",
		});
		const id = await mkService("registry.example.com/team/app:1.2.3", {
			source: { type: "image", image: "registry.example.com/team/app:1.2.3", registryId: reg.id },
		});

		const view = await owner.caller.service.checkImageUpdate({ id });

		expect(hub.callsOf("image.check")[0]?.op).toMatchObject({
			pullAuth: { server: "registry.example.com", username: "bot", password: "hunter2-hunter2" },
		});
		expect(JSON.stringify(view)).not.toContain("hunter2");
	});

	it("finds the saved credentials by the image's registry host when the service names no registry", async () => {
		await owner.caller.registry.create({
			name: "by-host",
			host: "harbor.example.com",
			username: "robot",
			password: "swordfish-swordfish",
		});
		const id = await mkService("harbor.example.com/team/api:4.0.1");

		await owner.caller.service.checkImageUpdate({ id });

		expect(hub.callsOf("image.check")[0]?.op).toMatchObject({
			pullAuth: { server: "harbor.example.com", username: "robot" },
		});
	});

	it("explains instead of failing when the check cannot run: a digest, an old agent, Kubernetes", async () => {
		const pinned = await mkService(`nginx:1.27.2@sha256:${"3".repeat(64)}`);
		const old = await mkService("nginx:1.27.2", {}, oldAgentNodeId);
		const kube = await mkService("nginx:1.27.2", {}, k8sNodeId);

		const pinnedView = await owner.caller.service.checkImageUpdate({ id: pinned });
		const oldView = await owner.caller.service.checkImageUpdate({ id: old });
		const kubeView = await owner.caller.service.checkImageUpdate({ id: kube });

		expect(pinnedView).toMatchObject({
			state: "unsupported",
			message: expect.stringMatching(/digest/),
		});
		expect(oldView).toMatchObject({
			state: "too_old",
			message: expect.stringMatching(/agent is too old/),
		});
		expect(kubeView).toMatchObject({
			state: "unsupported",
			message: expect.stringMatching(/Kubernetes/),
		});
		expect(hub.callsOf("image.check")).toHaveLength(0);
		expect(
			await h.db.db.select().from(serviceImageCheck).where(eq(serviceImageCheck.serviceId, old)),
		).toHaveLength(0);
		// The same states show up without anyone clicking.
		expect((await viewer.caller.service.get({ id: old })).imageUpdate?.state).toBe("too_old");
	});

	it("shows a service built from source no update state and refuses to check it", async () => {
		const created = await owner.caller.service.create({
			environmentId: envId,
			name: `git-${++counter}`,
			spec: sampleSpec(nodeId, { source: gitSource() }),
		});

		expect((await owner.caller.service.get({ id: created.id })).imageUpdate).toBeNull();
		expect(await codeOf(() => owner.caller.service.checkImageUpdate({ id: created.id }))).toBe(
			"BAD_REQUEST",
		);
	});

	it("forgets what it knew once the image of the service is edited", async () => {
		const id = await mkService("nginx:1.27.2");
		await owner.caller.service.checkImageUpdate({ id });
		expect((await owner.caller.service.get({ id })).imageUpdate?.state).toBe("available");

		await owner.caller.service.update({
			id,
			spec: sampleSpec(nodeId, { source: { type: "image", image: "nginx:1.27.3" } }),
		});

		expect((await owner.caller.service.get({ id })).imageUpdate).toMatchObject({
			state: "unchecked",
			image: "nginx:1.27.3",
			checkedAt: null,
		});
	});

	it("lets anyone who can read the service check it, and nobody else", async () => {
		const id = await mkService("nginx:1.27.2");

		expect((await viewer.caller.service.checkImageUpdate({ id })).state).toBe("available");
		expect(await codeOf(() => outsider.caller.service.checkImageUpdate({ id }))).toBe("NOT_FOUND");
		expect(await codeOf(() => h.anon.service.checkImageUpdate({ id }))).toBe("UNAUTHORIZED");
		expect((await outsider.caller.service.list({ limit: 50 })).items).toHaveLength(0);
	});

	it("shows the update state of a managed database in the database list", async () => {
		const created = await owner.caller.database.create({
			environmentId: envId,
			nodeId,
			engine: "postgres",
			name: `pg-${++counter}`,
		});
		await owner.caller.service.checkImageUpdate({ id: created.id });

		const listed = (await viewer.caller.database.list({ limit: 50 })).items.find(
			(d) => d.id === created.id,
		);

		expect(listed?.imageUpdate).toMatchObject({ state: "available", tag: "pinned" });
		expect(listed?.imageUpdate?.image).toMatch(/^postgres:\d+\.\d+/);
	});
});

describe("image update scheduler", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let orgId: string;
	let envId: string;
	let nodeId: string;
	let oldAgentNodeId: string;
	let counter = 0;
	let now = new Date("2026-06-01T10:00:00Z");
	let answer: ImageCheckResult | AppError;

	const mk = async (onNode = nodeId, image = "nginx:1.27.2") =>
		(
			await owner.caller.service.create({
				environmentId: envId,
				name: `s-${++counter}`,
				spec: sampleSpec(onNode, { source: { type: "image", image } }),
			})
		).id;
	const scheduler = () =>
		new ImageUpdateScheduler(h.deps, { now: () => now, batch: 50, intervalMs: HOUR_MS });
	const checked = () =>
		hub
			.callsOf("image.check")
			.map((c) => (c.op.kind === "image.check" ? c.op.ref?.workloadId : undefined));

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Scheduled");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		oldAgentNodeId = await h.addNode(orgId, "old-agent");
		await h.db.db
			.update(node)
			.set({ capabilities: ["imageCheck"] })
			.where(eq(node.id, nodeId));
		const project = await owner.caller.project.create({ name: "Storefront" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
		hub = new FakeHub().setOnline(nodeId).setOnline(oldAgentNodeId);
		hub.handle("image.check", () => {
			if (answer instanceof AppError) throw answer;
			return answer;
		});
		installHub(hub);
	});
	afterAll(async () => {
		installHub(null);
		await h.close();
	});
	beforeEach(() => {
		answer = { localDigests: [OLD], remoteDigest: OLD, sourceLabel: null };
		hub.calls.length = 0;
	});

	it("checks what was never checked, on agents that can, and leaves the rest alone", async () => {
		const due = await mk();
		const onOldAgent = await mk(oldAgentNodeId);
		const pinned = await mk(nodeId, `nginx:1.27.2@sha256:${"4".repeat(64)}`);

		const count = await scheduler().tick();

		expect(count).toBe(1);
		expect(checked()).toEqual([due]);
		expect((await owner.caller.service.get({ id: due })).imageUpdate?.state).toBe("current");
		expect(checked()).not.toContain(onOldAgent);
		expect(checked()).not.toContain(pinned);
	});

	it("does not check again before a day has passed, then does", async () => {
		const id = await mk();
		await scheduler().tick();
		hub.calls.length = 0;

		now = new Date(now.getTime() + 23 * HOUR_MS);
		await scheduler().tick();
		expect(checked()).not.toContain(id);

		now = new Date(now.getTime() + 2 * HOUR_MS);
		await scheduler().tick();
		expect(checked()).toContain(id);
	});

	it("retries a failed check after an hour, not on the next look", async () => {
		const id = await mk();
		answer = new AppError("AGENT_TIMEOUT", "The node did not answer.");
		await scheduler().tick();
		expect((await owner.caller.service.get({ id })).imageUpdate?.state).toBe("failed");
		hub.calls.length = 0;
		answer = { localDigests: [OLD], remoteDigest: NEW, sourceLabel: null };

		now = new Date(now.getTime() + 30 * 60_000);
		await scheduler().tick();
		expect(checked()).not.toContain(id);

		now = new Date(now.getTime() + 45 * 60_000);
		await scheduler().tick();
		expect(checked()).toContain(id);
		expect((await owner.caller.service.get({ id })).imageUpdate?.state).toBe("available");
	});

	it("checks a service again when its image was edited, whatever the clock says", async () => {
		const id = await mk();
		await scheduler().tick();
		hub.calls.length = 0;
		await owner.caller.service.update({
			id,
			spec: sampleSpec(nodeId, { source: { type: "image", image: "nginx:1.27.3" } }),
		});

		await scheduler().tick();

		expect(checked()).toContain(id);
	});

	it("skips an organization that turned the daily check off, but not the manual one", async () => {
		const id = await mk();
		await owner.caller.settings.update({ autoCheckImageUpdates: false });
		try {
			now = new Date(now.getTime() + 48 * HOUR_MS);
			await scheduler().tick();
			expect(checked()).not.toContain(id);

			expect((await owner.caller.service.checkImageUpdate({ id })).state).toBe("current");
		} finally {
			await owner.caller.settings.update({ autoCheckImageUpdates: true });
		}
		hub.calls.length = 0;
		// The manual check above was stamped with the real clock; a day later it is due again.
		now = new Date(Date.now() + 25 * HOUR_MS);
		await scheduler().tick();
		expect(checked()).toContain(id);
	});

	it("stops cleanly and never overlaps its own looks", async () => {
		const s = scheduler();
		const first = s.tick();
		expect(await s.tick()).toBe(0);
		await first;
		s.start();
		await s.stop();
	});
});

describe("image update after a deployment", () => {
	let w: World;
	let answer: ImageCheckResult;

	beforeAll(async () => {
		w = await createWorld(["deploy", "imageCheck"]);
		w.hub.handle("image.check", () => answer);
		installHub(w.hub);
	});
	afterAll(async () => {
		installHub(null);
		await closeWorld(w);
	});

	it("drops the update notice once a redeploy has pulled the newer image, and leaves unchecked services alone", async () => {
		const checkedBefore = await createService(w, "checked", {
			source: { type: "image", image: "nginx:1.27.2" },
		});
		const neverChecked = await createService(w, "never", {
			source: { type: "image", image: "nginx:1.27.2" },
		});
		answer = { localDigests: [OLD], remoteDigest: NEW, sourceLabel: null };
		expect((await w.owner.caller.service.checkImageUpdate({ id: checkedBefore.id })).state).toBe(
			"available",
		);

		// The node pulls the tag during the deployment, so afterwards it holds what the registry serves.
		answer = { localDigests: [NEW], remoteDigest: NEW, sourceLabel: null };
		const first = await w.owner.caller.service.deploy({ id: checkedBefore.id });
		const second = await w.owner.caller.service.deploy({ id: neverChecked.id });
		await waitForDeployment(w, first.deploymentId);
		await waitForDeployment(w, second.deploymentId);

		await until(
			async () =>
				(await w.owner.caller.service.get({ id: checkedBefore.id })).imageUpdate?.state ===
				"current",
		);
		expect((await w.owner.caller.service.get({ id: neverChecked.id })).imageUpdate?.state).toBe(
			"unchecked",
		);
		expect(
			w.hub.callsOf("image.check").map((c) => c.op.kind === "image.check" && c.op.ref?.workloadId),
		).not.toContain(neverChecked.id);
	});
});
