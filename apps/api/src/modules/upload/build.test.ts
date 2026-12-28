import { upload, uploadGrant } from "@wcws/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildZip } from "../../../../../packages/archive/test/builders";
import { BASE_URL } from "../../../test/harness";
import {
	builtImage,
	closeWorld,
	createService,
	createWorld,
	logLines,
	runningStatus,
	type World,
	waitForDeployment,
} from "../deploy/testing";

const DIGEST = `sha256:${"b".repeat(64)}`;

type GrantSeen = { nodeId: string; deploymentId: string | null; uploadId: string; expiresAt: Date };

describe("deploying an uploaded source", () => {
	let w: World;
	let counter = 0;
	let seen: GrantSeen[] = [];
	const name = (base: string) => `${base}-${++counter}`;

	const store = async (): Promise<{ uploadId: string; sha256: string; size: number }> => {
		const res = await w.h.app.fetch(
			new Request(`${BASE_URL}/api/uploads`, {
				method: "POST",
				body: buildZip([{ name: "Dockerfile", content: "FROM scratch\n" }]),
				headers: { cookie: w.owner.cookie, origin: BASE_URL },
			}),
		);
		expect(res.status).toBe(201);
		return (await res.json()) as { uploadId: string; sha256: string; size: number };
	};
	const uploadSource = (uploadId: string, over: Record<string, unknown> = {}) => ({
		type: "upload" as const,
		uploadId,
		rootDir: ".",
		build: { type: "dockerfile" as const, dockerfilePath: "Dockerfile", args: {} },
		...over,
	});

	beforeAll(async () => {
		w = await createWorld();
	});
	afterAll(async () => {
		await closeWorld(w);
	});
	beforeEach(() => {
		w.hub.calls.length = 0;
		seen = [];
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
		w.hub.handle("build.run", async (_n, op, ctx) => {
			if (op.kind !== "build.run") return {};
			if (op.upload) {
				const rows = await w.h.db.db
					.select()
					.from(uploadGrant)
					.where(eq(uploadGrant.id, op.upload.grantId));
				seen = rows.map((r) => ({
					nodeId: r.nodeId,
					deploymentId: r.deploymentId,
					uploadId: r.uploadId,
					expiresAt: r.expiresAt,
				}));
			}
			ctx.emit({ type: "event", event: "build.log", buildId: op.buildId, ts: 1, line: "Building" });
			return builtImage(op, DIGEST);
		});
	});

	it("builds from a short-lived grant bound to the build node and the deployment, then revokes it", async () => {
		const stored = await store();
		const svc = await createService(w, name("site"), { source: uploadSource(stored.uploadId) });
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("succeeded");

		const [call] = w.hub.callsOf("build.run");
		const op = call?.op;
		if (op?.kind !== "build.run") throw new Error("expected a build.run");
		expect(call?.nodeId).toBe(w.nodeId);
		expect(op.upload).toEqual({
			grantId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
			sha256: stored.sha256,
			sizeBytes: stored.size,
			format: "zip",
		});
		expect(op).not.toHaveProperty("repoUrl");
		expect(op).not.toHaveProperty("gitToken");
		expect(op.rootDir).toBe(".");

		// While the build ran the grant existed for exactly this node and deployment, and expired within minutes.
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			nodeId: w.nodeId,
			deploymentId,
			uploadId: stored.uploadId,
		});
		const lifetime = (seen[0]?.expiresAt.getTime() ?? 0) - Date.now();
		expect(lifetime).toBeGreaterThan(0);
		expect(lifetime).toBeLessThanOrEqual(10 * 60_000);
		// It is gone once the build is over, and the secret never reaches the deployment log.
		expect(await w.h.db.db.select().from(uploadGrant)).toEqual([]);
		expect((await logLines(w, deploymentId)).join("\n")).not.toContain(op.upload?.grantId ?? "x");
		expect(op.localOnly).toBe(true);
		expect(done.image).toBe(op.imageRef);
	});

	it("revokes the grant when the build fails", async () => {
		const stored = await store();
		w.hub.handle("build.run", () => {
			throw new Error("docker build exploded");
		});
		const svc = await createService(w, name("broken"), { source: uploadSource(stored.uploadId) });
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, deploymentId)).status).toBe("failed");
		expect(await w.h.db.db.select().from(uploadGrant)).toEqual([]);
	});

	it("fails clearly when the archive no longer exists, without calling the node", async () => {
		const stored = await store();
		const svc = await createService(w, name("orphan"), { source: uploadSource(stored.uploadId) });
		await w.h.db.db.delete(upload).where(eq(upload.id, stored.uploadId));
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toMatch(/no longer exists/);
		expect(w.hub.callsOf("build.run")).toHaveLength(0);
	});

	it("rolls back from the built image without needing the archive again", async () => {
		const stored = await store();
		const svc = await createService(w, name("rollable"), { source: uploadSource(stored.uploadId) });
		const first = await w.owner.caller.service.deploy({ id: svc.id });
		const built = await waitForDeployment(w, first.deploymentId);
		expect(built.status).toBe("succeeded");
		expect(w.hub.callsOf("build.run")).toHaveLength(1);
		// Revision 2 is what runs now, so revision 1 is something to roll back to.
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		const second = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, second.deploymentId)).status).toBe("succeeded");
		expect(w.hub.callsOf("build.run")).toHaveLength(2);

		await w.h.db.db.delete(upload).where(eq(upload.id, stored.uploadId));
		const back = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: built.revisionId,
		});
		expect((await waitForDeployment(w, back.deploymentId)).status).toBe("succeeded");
		expect(w.hub.callsOf("build.run")).toHaveLength(2);
	});
});
