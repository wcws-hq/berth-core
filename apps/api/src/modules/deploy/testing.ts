import { deployment, deploymentLog, node } from "@wcws/db";
import { DEPLOYMENT_TERMINAL, type Op, type WorkloadStatus } from "@wcws/shared";
import { asc, eq } from "drizzle-orm";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { FakeHub } from "../gateway/testing";
import { type DeployService, startDeployEngine, stopDeployEngine } from "./engine";

export type World = {
	h: Harness;
	owner: Actor;
	orgId: string;
	hub: FakeHub;
	nodeId: string;
	projectId: string;
	envId: string;
	engine: DeployService;
};

type ApplyOp = Extract<Op, { kind: "workload.apply" }>;

/** What a healthy node answers to `workload.apply`. */
export function runningStatus(op: ApplyOp): WorkloadStatus {
	return {
		workloadId: op.workload.workloadId,
		revisionId: op.workload.revisionId,
		phase: "running",
		readyReplicas: op.workload.spec.replicas,
		desiredReplicas: op.workload.spec.replicas,
		updatedAt: new Date().toISOString(),
	};
}

/**
 * A real Postgres-backed API, one online node that can deploy, build and scan, a project with an
 * environment, and the deploy engine running against a `FakeHub` that answers every apply healthy.
 */
export async function createWorld(
	capabilities: string[] = ["deploy", "build", "scan"],
): Promise<World> {
	const h = await createHarness();
	const orgId = await h.createOrg("Deploys");
	const owner = await h.addUser(orgId, "owner");
	const nodeId = await h.addNode(orgId);
	await h.db.db.update(node).set({ capabilities }).where(eq(node.id, nodeId));
	const hub = new FakeHub().setOnline(nodeId);
	hub.handle("workload.apply", (_node, op) =>
		op.kind === "workload.apply" ? runningStatus(op) : {},
	);
	const project = await owner.caller.project.create({ name: "Storefront" });
	const env = await owner.caller.environment.create({ projectId: project.id, name: "Production" });
	const engine = await startDeployEngine(h.deps, {
		hub: () => hub,
		worker: { pollMs: 40, maxConcurrent: 4 },
	});
	return { h, owner, orgId, hub, nodeId, projectId: project.id, envId: env.id, engine };
}

export async function closeWorld(w: World): Promise<void> {
	await stopDeployEngine();
	await w.h.close();
}

export async function createService(
	w: World,
	name: string,
	over: Record<string, unknown> = {},
	nodeId = w.nodeId,
) {
	return w.owner.caller.service.create({
		environmentId: w.envId,
		name,
		spec: sampleSpec(nodeId, over),
	});
}

export const gitSource = (over: Record<string, unknown> = {}) => ({
	type: "git" as const,
	repoUrl: "https://git.example.com/acme/shop.git",
	ref: "main",
	rootDir: ".",
	build: { type: "dockerfile" as const, dockerfilePath: "Dockerfile", args: {} },
	...over,
});

/**
 * What a node answers to `build.run`: the tag it built for a local build, the digest-pinned reference
 * after a push otherwise.
 */
export function builtImage(
	op: Extract<Op, { kind: "build.run" }>,
	digest: string,
): { imageRef: string; digest: string; sizeBytes: number } {
	const imageRef = op.localOnly ? op.imageRef : `${op.imageRef.replace(/:[^:/]+$/, "")}@${digest}`;
	return { imageRef, digest, sizeBytes: 1024 };
}

const FINAL: readonly string[] = DEPLOYMENT_TERMINAL;

/** Poll the deployment row until it reaches one of `until` (any terminal state by default). */
export async function waitForDeployment(
	w: World,
	deploymentId: string,
	until: readonly string[] = FINAL,
	timeoutMs = 60_000,
) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const row = (
			await w.h.db.db.select().from(deployment).where(eq(deployment.id, deploymentId)).limit(1)
		)[0];
		if (row && until.includes(row.status)) return row;
		if (Date.now() > deadline) {
			throw new Error(
				`deployment ${deploymentId} is ${row?.status ?? "missing"}, wanted ${until.join("|")}`,
			);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

export async function logLines(w: World, deploymentId: string): Promise<string[]> {
	const rows = await w.h.db.db
		.select()
		.from(deploymentLog)
		.where(eq(deploymentLog.deploymentId, deploymentId))
		.orderBy(asc(deploymentLog.id));
	return rows.map((r) => r.line);
}

/** Resolves when `check` returns true; for state that changes on the worker's schedule. */
export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("condition not reached in time");
		await new Promise((r) => setTimeout(r, 20));
	}
}
