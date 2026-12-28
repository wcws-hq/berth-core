import { auditLog, deployment, node, serviceImageScan } from "@wcws/db";
import {
	AppError,
	hasUrgentFix,
	type Op,
	type VulnFinding,
	type VulnScanResult,
} from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf } from "../../../test/harness";
import { RateLimiter } from "../../rate-limit";
import {
	builtImage,
	closeWorld,
	createService,
	createWorld,
	gitSource,
	runningStatus,
	until,
	type World,
	waitForDeployment,
} from "../deploy/testing";
import { installHub } from "../gateway/hub";
import { setDeployEngine as setTemplateDeployEngine } from "../template/engine-port";
import { ImageScanScheduler } from "./scheduler";
import { RUNNING_STALE_MS, settleScans } from "./service";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const finding = (
	id: string,
	severity: VulnFinding["severity"],
	over: Partial<VulnFinding> = {},
): VulnFinding => ({
	id,
	pkg: "libc6",
	installedVersion: "2.36-9",
	fixedVersion: null,
	severity,
	title: "Something is wrong",
	...over,
});

const zero = { critical: 0, high: 0, medium: 0, low: 0 };
const withIssues: VulnScanResult = {
	counts: { critical: 1, high: 2, medium: 0, low: 3 },
	fixable: { critical: 1, high: 0, medium: 0, low: 1 },
	findings: [
		finding("CVE-1", "critical", { fixedVersion: "2.36-10" }),
		finding("CVE-2", "high"),
		finding("CVE-3", "high"),
	],
	dbUpdatedAt: "2026-11-16T12:30:00.000Z",
};
const clean: VulnScanResult = {
	counts: zero,
	fixable: zero,
	findings: [],
	dbUpdatedAt: "2026-11-16T12:30:00.000Z",
};

describe("vulnerability scans of deployed images", () => {
	let w: World;
	let viewer: Actor;
	let developer: Actor;
	let outsider: Actor;
	let oldAgentNodeId: string;
	let k8sNodeId: string;
	let counter = 0;
	let answer: VulnScanResult | AppError | Promise<VulnScanResult>;
	let lastBuilt = "";

	const scans = (): Extract<Op, { kind: "image.vulnScan" }>[] =>
		w.hub.callsOf("image.vulnScan").flatMap((c) => (c.op.kind === "image.vulnScan" ? [c.op] : []));

	/** A service that has deployed, which is what a scan needs. */
	const deployed = async (over: Record<string, unknown> = {}, nodeId = w.nodeId) => {
		const svc = await createService(w, `svc-${++counter}`, over, nodeId);
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		await waitForDeployment(w, deploymentId);
		return svc.id;
	};
	const scan = async (id: string) => {
		const started = await w.owner.caller.service.scanImage({ id });
		await settleScans();
		return { started, view: (await w.owner.caller.service.get({ id })).imageScan };
	};

	beforeAll(async () => {
		w = await createWorld(["deploy", "build", "imageScan"]);
		viewer = await w.h.addUser(w.orgId, "viewer");
		developer = await w.h.addUser(w.orgId, "developer");
		outsider = await w.h.addUser(await w.h.createOrg("Elsewhere"), "owner");
		oldAgentNodeId = await w.h.addNode(w.orgId, "old-agent");
		k8sNodeId = await w.h.addNode(w.orgId, "kube");
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, oldAgentNodeId));
		await w.h.db.db
			.update(node)
			.set({ runtime: "kubernetes", capabilities: ["deploy"] })
			.where(eq(node.id, k8sNodeId));
		w.hub.setOnline(oldAgentNodeId).setOnline(k8sNodeId);
		installHub(w.hub);
		setTemplateDeployEngine(w.engine);
		w.hub.handle("image.vulnScan", async () => {
			const out = await answer;
			if (out instanceof AppError) throw out;
			return out;
		});
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
		w.hub.handle("build.run", (_n, op) => {
			if (op.kind !== "build.run") return {};
			const built = builtImage(op, `sha256:${"7".repeat(64)}`);
			lastBuilt = built.imageRef;
			return built;
		});
	});
	afterAll(async () => {
		setTemplateDeployEngine(null);
		installHub(null);
		await closeWorld(w);
	});
	beforeEach(() => {
		answer = withIssues;
		// The route is rate limited per user; each test gets a fresh allowance.
		w.h.deps.limiter = new RateLimiter();
		w.hub.calls.length = 0;
	});

	it("starts at once with state scanning, then keeps counts, fixable counts and findings, most severe first", async () => {
		const id = await deployed();
		const before = (await w.owner.caller.service.get({ id })).imageScan;
		expect(before).toMatchObject({ state: "unscanned", image: "nginx:1.27.2", findings: [] });

		const { started, view } = await scan(id);

		expect(started).toMatchObject({ state: "scanning", image: "nginx:1.27.2" });
		expect(view).toMatchObject({
			state: "found",
			counts: { critical: 1, high: 2, medium: 0, low: 3 },
			fixable: { critical: 1, low: 1 },
			dbUpdatedAt: "2026-11-16T12:30:00.000Z",
			stale: false,
			message: null,
		});
		expect(view.findings.map((f) => f.id)).toEqual(["CVE-1", "CVE-2", "CVE-3"]);
		expect(Date.now() - Date.parse(view.scannedAt ?? "")).toBeLessThan(15_000);
		expect(scans()[0]).toMatchObject({ image: "nginx:1.27.2", ref: { workloadId: id } });
	});

	it("says clean for an image the scanner knows no issue in", async () => {
		const id = await deployed();
		answer = clean;

		expect((await scan(id)).view).toMatchObject({ state: "clean", counts: zero, findings: [] });
	});

	it("keeps findings out of the lists and flags only a critical or high issue with a fix", async () => {
		const flagged = await deployed();
		const unfixed = await deployed();
		await scan(flagged);
		answer = { ...withIssues, fixable: { critical: 0, high: 0, medium: 0, low: 1 } };
		await scan(unfixed);

		const list = (await viewer.caller.service.list({ limit: 100 })).items;
		const a = list.find((s) => s.id === flagged);
		const b = list.find((s) => s.id === unfixed);

		expect(a?.imageScan).not.toHaveProperty("findings");
		expect(a?.imageScan).toMatchObject({ state: "found", counts: { critical: 1 } });
		expect(hasUrgentFix(a?.imageScan ?? null)).toBe(true);
		expect(hasUrgentFix(b?.imageScan ?? null)).toBe(false);
	});

	it("shows a failed scan with the node's words and replaces it with the next scan", async () => {
		const id = await deployed();
		answer = new AppError("AGENT_TIMEOUT", "image scan exceeded the 600s time limit");

		expect((await scan(id)).view).toMatchObject({
			state: "failed",
			message: "image scan exceeded the 600s time limit",
		});

		answer = clean;
		expect((await scan(id)).view.state).toBe("clean");
	});

	it("says the server is offline without sending anything", async () => {
		const id = await deployed();
		w.hub.setOnline(w.nodeId, false);
		try {
			expect((await scan(id)).view).toMatchObject({
				state: "failed",
				message: expect.stringMatching(/offline/),
			});
			expect(scans()).toHaveLength(0);
		} finally {
			w.hub.setOnline(w.nodeId);
		}
	});

	it("never runs two scans of one service at once, so a double click is harmless", async () => {
		const id = await deployed();
		const gate = Promise.withResolvers<VulnScanResult>();
		answer = gate.promise;

		const first = await w.owner.caller.service.scanImage({ id });
		const second = await w.owner.caller.service.scanImage({ id });
		await until(() => scans().length === 1);
		gate.resolve(withIssues);
		await settleScans();

		expect(first.state).toBe("scanning");
		expect(second.state).toBe("scanning");
		expect(scans()).toHaveLength(1);
		expect((await w.owner.caller.service.get({ id })).imageScan.state).toBe("found");
	});

	it("reads a scan that a restart cut off as failed, not as scanning for ever", async () => {
		const id = await deployed();
		await w.h.db.db.insert(serviceImageScan).values({
			serviceId: id,
			organizationId: w.orgId,
			image: "nginx:1.27.2",
			status: "running",
			startedAt: new Date(Date.now() - RUNNING_STALE_MS - 60_000),
		});

		const view = (await w.owner.caller.service.get({ id })).imageScan;

		expect(view).toMatchObject({ state: "failed", message: expect.stringMatching(/interrupted/) });
		// And a new scan may start over it.
		expect((await scan(id)).view.state).toBe("found");
	});

	it("explains instead of scanning when it cannot: an old agent, Kubernetes, a service that never deployed", async () => {
		const old = await createService(w, `old-${++counter}`, {}, oldAgentNodeId);
		const kube = await createService(w, `kube-${++counter}`, {}, k8sNodeId);
		// Built from source and never deployed: there is no image on any node yet.
		const fresh = await createService(w, `fresh-${++counter}`, { source: gitSource() });

		const oldView = await w.owner.caller.service.scanImage({ id: old.id });
		const kubeView = await w.owner.caller.service.scanImage({ id: kube.id });
		const freshView = await w.owner.caller.service.scanImage({ id: fresh.id });

		expect(oldView).toMatchObject({
			state: "too_old",
			message: expect.stringMatching(/agent is too old/),
		});
		expect(kubeView).toMatchObject({
			state: "unsupported",
			message: expect.stringMatching(/Kubernetes/),
		});
		expect(freshView).toMatchObject({
			state: "unscanned",
			message: expect.stringMatching(/Deploy the service first/),
		});
		expect(scans()).toHaveLength(0);
		expect((await viewer.caller.service.get({ id: old.id })).imageScan.state).toBe("too_old");
		expect(
			await w.h.db.db.select().from(serviceImageScan).where(eq(serviceImageScan.serviceId, old.id)),
		).toHaveLength(0);
	});

	it("scans what a build produced for a service built from source", async () => {
		const id = await deployed({ source: gitSource() });

		const { view } = await scan(id);

		expect(view).toMatchObject({ state: "found", image: lastBuilt });
		expect(scans()[0]?.image).toBe(lastBuilt);
	});

	it("marks the result out of date after a deployment, shows it still, and does not scan by itself", async () => {
		const id = await deployed();
		await scan(id);
		expect(hasUrgentFix((await w.owner.caller.service.get({ id })).imageScan)).toBe(true);
		w.hub.calls.length = 0;

		const { deploymentId } = await w.owner.caller.service.deploy({ id });
		await waitForDeployment(w, deploymentId);

		const view = (await w.owner.caller.service.get({ id })).imageScan;
		expect(view).toMatchObject({ state: "found", stale: true, counts: { critical: 1 } });
		expect(view.findings).toHaveLength(3);
		expect(hasUrgentFix(view)).toBe(false);
		expect(scans()).toHaveLength(0);

		// Scanning again is what clears it.
		expect((await scan(id)).view.stale).toBe(false);
	});

	it("forgets a scan of another image once the image of the service is edited", async () => {
		const id = await deployed();
		await scan(id);

		await w.owner.caller.service.update({
			id,
			spec: {
				...(await w.owner.caller.service.get({ id })).spec,
				source: { type: "image", image: "nginx:1.27.3" },
			},
		});

		expect((await w.owner.caller.service.get({ id })).imageScan).toMatchObject({
			state: "unscanned",
			image: "nginx:1.27.3",
			findings: [],
		});
	});

	it("needs service:update, is scoped to the organization and is audited", async () => {
		const id = await deployed();

		expect(await codeOf(() => viewer.caller.service.scanImage({ id }))).toBe("FORBIDDEN");
		expect(await codeOf(() => outsider.caller.service.scanImage({ id }))).toBe("NOT_FOUND");
		expect(await codeOf(() => w.h.anon.service.scanImage({ id }))).toBe("UNAUTHORIZED");
		expect(scans()).toHaveLength(0);

		await w.owner.caller.service.scanImage({ id });
		await settleScans();
		const entries = await w.h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "service.scan_image"), eq(auditLog.resourceId, id)));
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			actorId: w.owner.userId,
			resourceName: expect.stringMatching(/^svc-/),
		});
		// Anyone who can read the service sees the result.
		expect((await viewer.caller.service.get({ id })).imageScan.state).toBe("found");
		expect(
			(await developer.caller.service.list({ limit: 100 })).items.find((s) => s.id === id)
				?.imageScan.state,
		).toBe("found");
		expect((await outsider.caller.service.list({ limit: 100 })).items).toHaveLength(0);
	});

	it("shows the scan state of a managed database in the database list", async () => {
		const created = await w.owner.caller.database.create({
			environmentId: w.envId,
			nodeId: w.nodeId,
			engine: "postgres",
			name: `pg-${++counter}`,
		});
		await until(async () => {
			const row = await w.h.db.db
				.select()
				.from(deployment)
				.where(eq(deployment.serviceId, created.id));
			return row.some((d) => d.status === "succeeded");
		});
		await scan(created.id);

		const listed = (await viewer.caller.database.list({ limit: 50 })).items.find(
			(d) => d.id === created.id,
		);

		expect(listed?.imageScan).toMatchObject({ state: "found", counts: { critical: 1 } });
		expect(listed?.imageScan.image).toMatch(/^postgres:\d+\.\d+/);
	});
});

describe("weekly image scan", () => {
	let w: World;
	let counter = 0;
	let now = new Date();

	const scanned = (): string[] =>
		w.hub
			.callsOf("image.vulnScan")
			.flatMap((c) => (c.op.kind === "image.vulnScan" ? [c.op.ref.workloadId] : []));
	const scheduler = () => new ImageScanScheduler(w.h.deps, { now: () => now, batch: 50 });
	const deployed = async (nodeId = w.nodeId) => {
		const svc = await createService(w, `s-${++counter}`, {}, nodeId);
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		await waitForDeployment(w, deploymentId);
		return svc.id;
	};

	beforeAll(async () => {
		w = await createWorld(["deploy", "imageScan"]);
		installHub(w.hub);
		w.hub.handle("image.vulnScan", () => clean);
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
	});
	afterAll(async () => {
		installHub(null);
		await closeWorld(w);
	});
	beforeEach(() => {
		w.hub.calls.length = 0;
		now = new Date();
	});

	it("does nothing for an organization that did not turn it on, which is the default", async () => {
		const id = await deployed();

		expect(await scheduler().tick()).toBe(0);

		expect(scanned()).not.toContain(id);
		expect((await w.owner.caller.settings.get()).autoScanImages).toBe(false);
	});

	it("scans due services of an organization that turned it on, one a time, and skips what cannot or need not be scanned", async () => {
		const due = await deployed();
		const stopped = await deployed();
		await w.owner.caller.service.stop({ id: stopped });
		const neverDeployed = (await createService(w, `never-${++counter}`)).id;
		const oldAgent = await w.h.addNode(w.orgId, "old");
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, oldAgent));
		w.hub.setOnline(oldAgent);
		const onOldAgent = await deployed(oldAgent);
		await w.owner.caller.settings.update({ autoScanImages: true });

		await scheduler().tick();
		await settleScans();

		expect(scanned()).toContain(due);
		for (const skipped of [stopped, neverDeployed, onOldAgent])
			expect(scanned()).not.toContain(skipped);
		expect((await w.owner.caller.service.get({ id: due })).imageScan.state).toBe("clean");
	});

	it("scans again after a week and not before", async () => {
		const id = await deployed();
		await w.owner.caller.settings.update({ autoScanImages: true });
		await scheduler().tick();
		w.hub.calls.length = 0;

		now = new Date(now.getTime() + 6 * DAY_MS);
		await scheduler().tick();
		expect(scanned()).not.toContain(id);

		now = new Date(now.getTime() + 2 * DAY_MS);
		await scheduler().tick();
		expect(scanned()).toContain(id);
	});

	it("never overlaps its own looks", async () => {
		const s = scheduler();
		const first = s.tick();
		expect(await s.tick()).toBe(0);
		await first;
		s.start();
		await s.stop();
	});
});
