import { deployment, deploymentLog, node, serviceRevision } from "@wcws/db";
import { AppError, type Op } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setDeployEngine as setTemplateDeployEngine } from "../template/engine-port";
import {
	closeWorld,
	createService,
	createWorld,
	logLines,
	runningStatus,
	type World,
	waitForDeployment,
} from "./testing";

type ReleaseOp = Extract<Op, { kind: "workload.release" }>;

const SECRET = "postgres://app:hunter2-correct-horse@db.internal/shop";

describe("release command in the deploy pipeline", () => {
	let w: World;
	let counter = 0;
	const name = (base: string) => `${base}-${++counter}`;

	const releases = (): ReleaseOp[] =>
		w.hub
			.callsOf("workload.release")
			.flatMap((c) => (c.op.kind === "workload.release" ? [c.op] : []));
	const order = (): string[] => w.hub.calls.map((c) => c.op.kind);
	const succeedingRelease = () =>
		w.hub.handle("workload.release", () => ({ exitCode: 0, timedOut: false, durationMs: 1200 }));
	const deploy = async (id: string) => {
		const { deploymentId } = await w.owner.caller.service.deploy({ id });
		return { deploymentId, done: await waitForDeployment(w, deploymentId) };
	};

	beforeAll(async () => {
		w = await createWorld();
	});
	afterAll(async () => {
		setTemplateDeployEngine(null);
		await closeWorld(w);
	});
	beforeEach(() => {
		w.hub.calls.length = 0;
		w.hub.setOnline(w.nodeId);
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
		succeedingRelease();
	});

	it("runs after the image is ready and before the apply call, with the resolved environment", async () => {
		await w.owner.caller.secret.create({
			environmentId: w.envId,
			name: "DATABASE_URL",
			value: SECRET,
		});
		const svc = await createService(w, name("migrate"), {
			env: { NODE_ENV: "production" },
			secretEnv: [{ name: "DATABASE_URL", secretName: "DATABASE_URL" }],
			releaseCommand: ["npx", "prisma", "db", "push"],
		});
		const { deploymentId, done } = await deploy(svc.id);

		expect(done.status).toBe("succeeded");
		expect(order()).toEqual(["workload.release", "workload.apply"]);
		const [release] = releases();
		expect(release).toMatchObject({
			command: ["npx", "prisma", "db", "push"],
			timeoutSec: 300,
			workload: {
				workloadId: svc.id,
				image: done.image,
				secrets: { DATABASE_URL: SECRET },
				spec: { env: { NODE_ENV: "production" } },
			},
		});
		// What serves is the same workload; the command itself is not part of what a node applies.
		const applied = w.hub.callsOf("workload.apply")[0]?.op;
		if (applied?.kind !== "workload.apply") throw new Error("expected an apply call");
		expect(release?.workload.image).toBe(applied.workload.image);
		expect(release?.workload.spec.replicas).toBe(applied.workload.spec.replicas);
		expect(JSON.stringify(applied.workload)).not.toContain("releaseCommand");
		expect(JSON.stringify(release?.workload)).not.toContain("releaseCommand");
		expect(w.hub.callsOf("workload.release")[0]?.nodeId).toBe(w.nodeId);
		const lines = await logLines(w, deploymentId);
		expect(lines).toContain("$ npx prisma db push");
		expect(lines.some((l) => l.includes("The release command finished in 1.2s."))).toBe(true);
	});

	it("resolves database links on the control plane exactly as for the main container", async () => {
		setTemplateDeployEngine(w.engine);
		const dbName = name("relpg");
		const created = await w.owner.caller.database.create({
			environmentId: w.envId,
			nodeId: w.nodeId,
			engine: "postgres",
			name: dbName,
		});
		expect((await waitForDeployment(w, created.deploymentId ?? "")).status).toBe("succeeded");
		const conn = await w.owner.caller.database.revealConnection({ id: created.id });
		const svc = await createService(w, name("linkedrelease"), {
			databaseLinks: [{ env: "DATABASE_URL", service: dbName, part: "url" }],
			releaseCommand: ["npm", "run", "migrate"],
		});
		w.hub.calls.length = 0;
		const { deploymentId, done } = await deploy(svc.id);
		expect(done.status).toBe("succeeded");
		expect(releases()[0]?.workload.secrets).toEqual({ DATABASE_URL: conn.connectionString });
		expect(JSON.stringify(releases()[0]?.workload.spec)).not.toContain("databaseLinks");
		const stored = JSON.stringify(
			await w.h.db.db
				.select()
				.from(deploymentLog)
				.where(eq(deploymentLog.deploymentId, deploymentId)),
		);
		expect(stored).not.toContain(conn.password);
	});

	it("streams the output into the deployment log with secret values removed", async () => {
		await w.owner.caller.secret.create({
			environmentId: w.envId,
			name: "REL_DATABASE_URL",
			value: SECRET,
		});
		const svc = await createService(w, name("logs"), {
			secretEnv: [{ name: "DATABASE_URL", secretName: "REL_DATABASE_URL" }],
			releaseCommand: ["sh", "-c", "echo migrating"],
		});
		w.hub.handle("workload.release", (_n, op, ctx) => {
			if (op.kind !== "workload.release") return {};
			const line = (text: string) =>
				ctx.emit({
					type: "event",
					event: "release.log",
					releaseId: op.releaseId,
					ts: 1,
					line: text,
				});
			line("Applying migration 001_init");
			line(`connecting to ${SECRET}`);
			ctx.emit({
				type: "event",
				event: "release.log",
				releaseId: "rel_someone_else",
				ts: 2,
				line: "output of another release",
			});
			return { exitCode: 0, timedOut: false, durationMs: 10 };
		});
		const { deploymentId, done } = await deploy(svc.id);
		expect(done.status).toBe("succeeded");
		const lines = await logLines(w, deploymentId);
		expect(lines).toContain("Applying migration 001_init");
		expect(lines.some((l) => l.includes("connecting to"))).toBe(true);
		expect(lines).not.toContain("output of another release");
		expect(JSON.stringify(lines)).not.toContain("hunter2");
	});

	it("fails the deployment with the exit code and never applies the new revision", async () => {
		const svc = await createService(w, name("failing"), { releaseCommand: ["false"] });
		const first = await deploy(svc.id);
		expect(first.done.status).toBe("succeeded");
		w.hub.handle("workload.release", (_n, op, ctx) => {
			if (op.kind !== "workload.release") return {};
			ctx.emit({
				type: "event",
				event: "release.log",
				releaseId: op.releaseId,
				ts: 1,
				line: "P1001: Can't reach database server",
			});
			return { exitCode: 7, timedOut: false, durationMs: 90 };
		});
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		w.hub.calls.length = 0;

		const second = await deploy(svc.id);
		expect(second.done.status).toBe("failed");
		expect(second.done.error).toContain("exit code 7");
		expect(second.done.error).toContain("previous revision keeps serving");
		// No apply, no stop and no removal: the node keeps running what it ran.
		expect(order()).toEqual(["workload.release"]);
		expect(await logLines(w, second.deploymentId)).toContain("P1001: Can't reach database server");
		const pinned = await w.h.db.db
			.select()
			.from(serviceRevision)
			.where(eq(serviceRevision.id, second.done.revisionId));
		expect(pinned[0]?.image ?? null).toBeNull();
		const status = await w.owner.caller.service.status({ id: svc.id });
		expect(status.activeRevision?.id).toBe(first.done.revisionId);
	});

	it("fails on a timeout and passes the configured time limit to the node", async () => {
		const svc = await createService(w, name("slow"), {
			releaseCommand: ["sleep", "999"],
			releaseTimeoutSec: 45,
		});
		w.hub.handle("workload.release", () => ({ exitCode: 124, timedOut: true, durationMs: 45_000 }));
		const { done } = await deploy(svc.id);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("did not finish within 45s");
		expect(releases()[0]?.timeoutSec).toBe(45);
		expect(w.hub.callsOf("workload.apply")).toHaveLength(0);
	});

	it("fails with the node's reason when the node cannot run it", async () => {
		const svc = await createService(w, name("refused"), { releaseCommand: ["true"] });
		w.hub.handle("workload.release", () => {
			throw new AppError(
				"RUNTIME_ERROR",
				"The release container could not be created: no such image",
			);
		});
		const { done } = await deploy(svc.id);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("could not be created");
		expect(w.hub.callsOf("workload.apply")).toHaveLength(0);
	});

	it("fails when the node's answer is unreadable", async () => {
		const svc = await createService(w, name("garbled"), { releaseCommand: ["true"] });
		w.hub.handle("workload.release", () => ({ nonsense: true }));
		const { done } = await deploy(svc.id);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("unreadable release result");
		expect(w.hub.callsOf("workload.apply")).toHaveLength(0);
	});

	it("does nothing for a service without a release command", async () => {
		const svc = await createService(w, name("plain"));
		const { done } = await deploy(svc.id);
		expect(done.status).toBe("succeeded");
		expect(w.hub.callsOf("workload.release")).toHaveLength(0);
	});

	it("runs again for a redeploy of the same revision", async () => {
		const svc = await createService(w, name("again"), { releaseCommand: ["true"] });
		const a = await deploy(svc.id);
		const b = await deploy(svc.id);
		expect(a.done.revisionId).toBe(b.done.revisionId);
		expect(releases()).toHaveLength(2);
	});

	it("does not run for a rollback or a restart, which put back an image that already ran it", async () => {
		const svc = await createService(w, name("rollback"), { releaseCommand: ["true"] });
		const first = await deploy(svc.id);
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		const second = await deploy(svc.id);
		expect(second.done.status).toBe("succeeded");
		expect(releases()).toHaveLength(2);

		const back = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: first.done.revisionId,
		});
		const rolledBack = await waitForDeployment(w, back.deploymentId);
		expect(rolledBack.status).toBe("succeeded");
		expect(rolledBack.trigger).toBe("rollback");
		expect(releases()).toHaveLength(2);
		expect(w.hub.callsOf("workload.apply")).toHaveLength(3);

		await w.owner.caller.service.stop({ id: svc.id });
		const started = await w.owner.caller.service.start({ id: svc.id });
		const restarted = await waitForDeployment(w, started.deploymentId);
		expect(restarted.trigger).toBe("restart");
		expect(restarted.status).toBe("succeeded");
		expect(releases()).toHaveLength(2);
		expect(w.hub.callsOf("workload.apply")).toHaveLength(4);
	});

	it("refuses a release command on a Kubernetes node before any call to it", async () => {
		const kube = await w.h.addNode(w.orgId, name("kube"));
		await w.h.db.db
			.update(node)
			.set({ runtime: "kubernetes", capabilities: ["deploy"] })
			.where(eq(node.id, kube));
		w.hub.setOnline(kube);
		try {
			const svc = await createService(w, name("kube-release"), { releaseCommand: ["true"] }, kube);
			const { done } = await deploy(svc.id);
			expect(done.status).toBe("failed");
			expect(done.error).toContain("Policy violation");
			expect(done.error).toContain("releaseCommand");
			expect(done.error).toContain("Kubernetes nodes cannot run a release command");
			expect(w.hub.calls).toHaveLength(0);
		} finally {
			w.hub.setOnline(kube, false);
		}
	});

	it("keeps the stage flow of a deployment unchanged: the release runs while it is deploying", async () => {
		const svc = await createService(w, name("stages"), { releaseCommand: ["true"] });
		let during: string | undefined;
		w.hub.handle("workload.release", async () => {
			const rows = await w.h.db.db
				.select({ status: deployment.status })
				.from(deployment)
				.where(eq(deployment.serviceId, svc.id));
			during = rows.at(-1)?.status;
			return { exitCode: 0, timedOut: false, durationMs: 1 };
		});
		const { done } = await deploy(svc.id);
		expect(done.status).toBe("succeeded");
		expect(during).toBe("deploying");
	});
});
