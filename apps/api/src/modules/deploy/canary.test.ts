import { auditLog, deployment } from "@wcws/db";
import { type CanaryState, CanaryStateSchema, type Op, type WorkloadStatus } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CanaryStatsSource, CanaryWindowStats } from "../requests/canary-stats";
import type { CanaryClock } from "./canary";
import { startDeployEngine, stopDeployEngine } from "./engine";
import {
	closeWorld,
	createService,
	createWorld,
	logLines,
	runningStatus,
	until,
	type World,
	waitForDeployment,
} from "./testing";

/** Virtual time: sleeping moves it forward at once, so a ten minute rollout runs in milliseconds. */
class FakeClock implements CanaryClock {
	t = Date.parse("2030-01-01T00:00:00Z");
	onSleep: (nowMs: number) => Promise<void> | void = () => undefined;
	now(): number {
		return this.t;
	}
	async sleep(ms: number, signal: AbortSignal): Promise<void> {
		if (signal.aborted) return;
		this.t += ms;
		await this.onSleep(this.t);
		await new Promise((r) => setImmediate(r));
	}
}

const good: CanaryWindowStats = {
	canary: { requests: 200, errors: 0, p95Ms: 30 },
	stable: { requests: 800, errors: 1, p95Ms: 28 },
};

describe("stepped canary decision loop", () => {
	let w: World;
	let clock: FakeClock;
	let stats: CanaryWindowStats;
	let counter = 0;
	const ops = (kind: Op["kind"]) => w.hub.callsOf(kind).map((c) => c.op);
	const canarySpec = (slo: Record<string, unknown> = {}) => ({
		ports: [{ container: 80 }],
		domains: [{ host: `shop${++counter}.example.com`, port: 80, path: "/", https: false }],
		strategy: { type: "canary", slo: { steps: [10, 50], observeSec: 30, ...slo } },
	});

	const stateOf = async (id: string): Promise<CanaryState> => {
		const row = (await w.h.db.db.select().from(deployment).where(eq(deployment.id, id)))[0];
		return CanaryStateSchema.parse(row?.canary);
	};

	const deploy = async (slo: Record<string, unknown> = {}) => {
		const svc = await createService(w, `canary-${++counter}`, canarySpec(slo));
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		return { svc, deploymentId };
	};

	beforeAll(async () => {
		w = await createWorld();
		clock = new FakeClock();
		await startDeployEngine(w.h.deps, {
			hub: () => w.hub,
			worker: { pollMs: 40, maxConcurrent: 4 },
			canary: {
				clock,
				tickMs: 1_000,
				stats: async () => stats,
			} satisfies { clock: CanaryClock; tickMs: number; stats: CanaryStatsSource },
		});
	});
	afterAll(async () => {
		await closeWorld(w);
	});
	beforeEach(() => {
		w.hub.calls.length = 0;
		w.hub.setOnline(w.nodeId);
		stats = good;
		clock.onSleep = () => undefined;
		// The node holds a healthy canary after apply and reports it healthy while it is observed.
		w.hub.handle("workload.apply", (_n, op) => {
			if (op.kind !== "workload.apply") return {};
			const s: WorkloadStatus = {
				...runningStatus(op),
				canary: {
					revisionId: op.workload.revisionId,
					phase: "running",
					readyReplicas: 1,
					desiredReplicas: 1,
				},
			};
			return s;
		});
		w.hub.handle("workload.status", (_n, op) => {
			if (op.kind !== "workload.status") return [];
			return op.refs.map((r) => ({
				...runningStatus({
					kind: "workload.apply",
					workload: { workloadId: r.workloadId, revisionId: "x", spec: { replicas: 1 } },
				} as never),
				canary: { revisionId: "x", phase: "running", readyReplicas: 1, desiredReplicas: 1 },
			}));
		});
	});

	it("walks every step, then promotes, and ends succeeded with an evaluation table", async () => {
		const { deploymentId } = await deploy();
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("succeeded");
		expect(
			ops("workload.canary.setWeight").map((o) =>
				o.kind === "workload.canary.setWeight" ? o.percent : -1,
			),
		).toEqual([10, 50]);
		expect(ops("workload.canary.promote")).toHaveLength(1);
		expect(ops("workload.canary.abort")).toHaveLength(0);
		const state = await stateOf(deploymentId);
		expect(state.phase).toBe("promoted");
		expect(state.evaluations.map((e) => [e.weight, e.verdict])).toEqual([
			[10, "pass"],
			[50, "pass"],
		]);
		expect(state.evaluations[0]?.canary.requests).toBe(200);
		const audits = await w.h.db.db
			.select()
			.from(auditLog)
			.where(
				and(
					eq(auditLog.action, "deployment.canary_promote"),
					eq(auditLog.resourceId, deploymentId),
				),
			);
		expect(audits).toHaveLength(1);
	});

	it("rolls back at once when the canary breaks the error limit and says why", async () => {
		stats = { ...good, canary: { requests: 100, errors: 10, p95Ms: 30 } };
		const { deploymentId } = await deploy();
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("rolled_back");
		expect(done.error).toMatch(/error rate is 10%.*above the limit of 2%/);
		expect(ops("workload.canary.abort")).toHaveLength(1);
		expect(ops("workload.canary.promote")).toHaveLength(0);
		const state = await stateOf(deploymentId);
		expect(state.phase).toBe("aborted");
		expect(state.evaluations.at(-1)?.verdict).toBe("breach");
		expect((await logLines(w, deploymentId)).join("\n")).toMatch(/Verdict: breach/);
	});

	it("extends a quiet step three times and then rolls back", async () => {
		stats = { ...good, canary: { requests: 2, errors: 0, p95Ms: 30 } };
		const { deploymentId } = await deploy();
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("rolled_back");
		const verdicts = (await stateOf(deploymentId)).evaluations.map((e) => e.verdict);
		expect(verdicts).toEqual(["extended", "extended", "extended", "insufficient_rollback"]);
	});

	it("promotes a quiet canary when the traffic policy says so", async () => {
		stats = { ...good, canary: { requests: 0, errors: 0, p95Ms: null } };
		const { deploymentId } = await deploy({ onInsufficientTraffic: "promote" });
		expect((await waitForDeployment(w, deploymentId)).status).toBe("succeeded");
		expect(ops("workload.canary.promote")).toHaveLength(1);
	});

	it("carries out a manual abort, audited, at the next look", async () => {
		const { svc, deploymentId } = await deploy({ steps: [10, 50], observeSec: 3600 });
		await until(async () => (await stateOf(deploymentId).catch(() => null))?.phase === "observing");
		await w.owner.caller.deployment.abortCanary({ id: deploymentId });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("rolled_back");
		expect(done.error).toMatch(/person rolled the canary back/);
		expect((await stateOf(deploymentId)).evaluations.at(-1)?.verdict).toBe("manual_abort");
		const audits = await w.h.db.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.resourceId, deploymentId));
		expect(
			audits.some((a) => a.action === "deployment.canary_abort" && a.actorType === "user"),
		).toBe(true);
		expect(svc.id).toBeTruthy();
	});

	it("carries out a manual promote and refuses a decision once the rollout is over", async () => {
		const { deploymentId } = await deploy({ observeSec: 3600 });
		await until(async () => (await stateOf(deploymentId).catch(() => null))?.phase === "observing");
		await w.owner.caller.deployment.promoteCanary({ id: deploymentId });
		expect((await waitForDeployment(w, deploymentId)).status).toBe("succeeded");
		expect((await stateOf(deploymentId)).evaluations.at(-1)?.verdict).toBe("manual_promote");
		await expect(
			w.owner.caller.deployment.promoteCanary({ id: deploymentId }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("cancel rolls the canary back and ends the deployment cancelled", async () => {
		const { deploymentId } = await deploy({ observeSec: 3600 });
		await until(async () => (await stateOf(deploymentId).catch(() => null))?.phase === "observing");
		await w.owner.caller.deployment.cancel({ id: deploymentId });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("cancelled");
		expect(ops("workload.canary.abort")).toHaveLength(1);
	});

	it("rolls back when the canary stops being healthy while observed", async () => {
		w.hub.handle("workload.status", (_n, op) =>
			op.kind === "workload.status"
				? op.refs.map((r) => ({
						workloadId: r.workloadId,
						phase: "running",
						readyReplicas: 1,
						desiredReplicas: 1,
						updatedAt: new Date().toISOString(),
						canary: {
							revisionId: "x",
							phase: "failed",
							readyReplicas: 0,
							desiredReplicas: 1,
							message: "crash loop",
						},
					}))
				: [],
		);
		const { deploymentId } = await deploy({ observeSec: 3600 });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("rolled_back");
		expect(done.error).toMatch(/not healthy/);
	});
});

describe("stepped canary after a control plane restart", () => {
	it("resumes an undecided canary where it left off and still takes a decision", async () => {
		const w = await createWorld();
		const clock = new FakeClock();
		// The decision loop waits here instead of racing through the observation time.
		let gate = Promise.withResolvers<void>();
		clock.onSleep = () => gate.promise;
		const start = () =>
			startDeployEngine(w.h.deps, {
				hub: () => w.hub,
				worker: { pollMs: 40, maxConcurrent: 4 },
				canary: { clock, tickMs: 1_000, stats: async () => good },
			});
		try {
			w.hub.setOnline(w.nodeId);
			w.hub.handle("workload.apply", (_n, op) => {
				if (op.kind !== "workload.apply") return {};
				return {
					...runningStatus(op),
					canary: {
						revisionId: op.workload.revisionId,
						phase: "running",
						readyReplicas: 1,
						desiredReplicas: 1,
					},
				} satisfies WorkloadStatus;
			});
			w.hub.handle("workload.status", (_n, op) =>
				op.kind === "workload.status"
					? op.refs.map((r) => ({
							workloadId: r.workloadId,
							phase: "running",
							readyReplicas: 1,
							desiredReplicas: 1,
							updatedAt: new Date().toISOString(),
							canary: { revisionId: "x", phase: "running", readyReplicas: 1, desiredReplicas: 1 },
						}))
					: [],
			);
			await start();
			const svc = await createService(w, "canary-restart", {
				ports: [{ container: 80 }],
				domains: [{ host: "restart.example.com", port: 80, path: "/", https: false }],
				strategy: { type: "canary", slo: { steps: [10, 50], observeSec: 3600 } },
			});
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const read = async () => {
				const row = (
					await w.h.db.db.select().from(deployment).where(eq(deployment.id, deploymentId))
				)[0];
				return { status: row?.status, state: CanaryStateSchema.safeParse(row?.canary) };
			};
			await until(async () => {
				const { state } = await read();
				return state.success && state.data.phase === "observing";
			});
			const before = (await read()).state;
			if (!before.success) throw new Error("canary state is missing before the restart");

			const stopping = stopDeployEngine();
			gate.resolve();
			await stopping;
			const stopped = await read();
			// Stopping leaves the rollout undecided instead of failing it.
			expect(["succeeded", "failed", "rolled_back", "cancelled"]).not.toContain(stopped.status);

			gate = Promise.withResolvers<void>();
			await start();
			await until(async () => {
				const { state } = await read();
				return state.success && state.data.phase === "observing";
			});
			const after = (await read()).state;
			if (!after.success) throw new Error("canary state is missing after the restart");
			expect(after.data.stepIndex).toBe(before.data.stepIndex);
			expect(after.data.stepStartedAt).toBe(before.data.stepStartedAt);
			expect(after.data.canaryRevisionId).toBe(before.data.canaryRevisionId);

			await w.owner.caller.deployment.promoteCanary({ id: deploymentId });
			gate.resolve();
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("succeeded");
			expect(done.error ?? "").not.toMatch(/Interrupted/);
		} finally {
			gate.resolve();
			await closeWorld(w);
		}
	});
});
