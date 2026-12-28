import { auditLog, node, service, serviceRevision } from "@wcws/db";
import { AppError } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";

const PUBLIC_ADDRESS = "93.184.216.34";

describe("database external access", () => {
	let h: Harness;
	let engine: RecordingEngine;
	let owner: Actor;
	let developer: Actor;
	let seeOnly: Actor;
	let other: Actor;
	let orgId: string;
	let envId: string;
	let nodeId: string;
	let counter = 0;

	const allow = (over: { ports: boolean; allInterfaces: boolean }) =>
		owner.caller.settings.update({
			allowPublishedPorts: over.ports,
			allowPublishOnAllInterfaces: over.allInterfaces,
		});
	const create = async (name = `db-${++counter}`) => {
		const created = await owner.caller.database.create({
			environmentId: envId,
			nodeId,
			engine: "postgres",
			name,
		});
		engine.deploys.length = 0;
		return { id: created.id, name };
	};
	const specOf = async (id: string) => (await owner.caller.service.get({ id })).spec;
	const audits = (action: string) =>
		h.db.db.select().from(auditLog).where(eq(auditLog.action, action));

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("External access");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		// Can read services but not the organization policy: the reason must reach them anyway.
		seeOnly = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["service:read"], "services-only"),
			"seeonly",
		);
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Storefront" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
		vi.spyOn(h.deps.limiter, "hit").mockReturnValue({ ok: true });
		installHub(new FakeHub());
		engine = new RecordingEngine(h.db.db);
		setDeployEngine(engine);
	});
	afterAll(async () => {
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});
	afterEach(async () => {
		engine.deploys.length = 0;
		engine.rejectDeploy = null;
		await allow({ ports: false, allInterfaces: false });
		await h.db.db.update(node).set({ info: {} }).where(eq(node.id, nodeId));
	});

	it("is off by default and says why it cannot be turned on, even for someone who cannot read the policy", async () => {
		const db = await create();
		const access = await seeOnly.caller.database.externalAccess({ id: db.id });
		expect(access).toMatchObject({
			enabled: false,
			port: null,
			containerPort: 5432,
			host: null,
			suggestedPort: 15432,
			canEnable: false,
			connectionString: null,
		});
		expect(access.disabledReason).toContain("Published ports are turned off");
		expect((await specOf(db.id)).ports.every((p) => p.publish === undefined)).toBe(true);

		await allow({ ports: true, allInterfaces: false });
		const second = await seeOnly.caller.database.externalAccess({ id: db.id });
		expect(second.canEnable).toBe(false);
		expect(second.disabledReason).toContain("all interfaces");

		await allow({ ports: true, allInterfaces: true });
		expect(await seeOnly.caller.database.externalAccess({ id: db.id })).toMatchObject({
			canEnable: true,
			disabledReason: null,
		});
	});

	it("publishes the port on all interfaces as a new revision, audits it and redeploys", async () => {
		const db = await create();
		await allow({ ports: true, allInterfaces: true });
		const before = (await owner.caller.service.get({ id: db.id })).currentRevision;

		const result = await owner.caller.database.setExternalAccess({ id: db.id, enabled: true });

		expect(result.access).toMatchObject({ enabled: true, port: 15432, canEnable: true });
		expect(result.deploymentId).toMatch(/^dep_/);
		expect(result.deployError).toBeNull();
		expect(engine.deploys).toHaveLength(1);
		const spec = await specOf(db.id);
		expect(spec.ports[0]).toMatchObject({
			container: 5432,
			publish: { hostPort: 15432, bindAddress: "0.0.0.0" },
		});
		const svc = await owner.caller.service.get({ id: db.id });
		expect(svc.currentRevision).toBe((before ?? 0) + 1);
		const [revision] = await h.db.db
			.select()
			.from(serviceRevision)
			.where(
				and(
					eq(serviceRevision.serviceId, db.id),
					eq(serviceRevision.number, svc.currentRevision ?? 0),
				),
			);
		expect(revision?.note).toBe("External access on, port 15432");

		const [entry] = await audits("database.external_access");
		expect(entry).toMatchObject({ resourceId: db.id });
		expect(entry?.metadata).toMatchObject({
			enabled: true,
			hostPort: 15432,
			bindAddress: "0.0.0.0",
		});
	});

	it("shows the masked external connection string only while enabled, with the server address when known", async () => {
		const db = await create();
		await allow({ ports: true, allInterfaces: true });
		expect((await owner.caller.database.connection({ id: db.id })).external).toBeNull();

		await h.db.db
			.update(node)
			.set({ info: { connectedFrom: PUBLIC_ADDRESS } })
			.where(eq(node.id, nodeId));
		await owner.caller.database.setExternalAccess({ id: db.id, enabled: true, port: 15555 });

		const connection = await owner.caller.database.connection({ id: db.id });
		expect(connection.external).toEqual({
			host: PUBLIC_ADDRESS,
			port: 15555,
			connectionString: `postgresql://app:********@${PUBLIC_ADDRESS}:15555/${db.name.replace(/-/g, "_")}`,
		});
		expect(connection.connectionString).toContain(`@${db.name}:5432/`);

		const revealed = await owner.caller.database.revealConnection({ id: db.id });
		expect(revealed.externalConnectionString).toContain(`@${PUBLIC_ADDRESS}:15555/`);
		expect(revealed.externalConnectionString).toContain(revealed.password);

		await h.db.db.update(node).set({ info: {} }).where(eq(node.id, nodeId));
		const unknown = await owner.caller.database.externalAccess({ id: db.id });
		expect(unknown.host).toBeNull();
		expect(unknown.connectionString).toContain("<server address>:15555");
	});

	it("turns it off again, removing the published port", async () => {
		const db = await create();
		await allow({ ports: true, allInterfaces: true });
		await owner.caller.database.setExternalAccess({ id: db.id, enabled: true });
		engine.deploys.length = 0;

		const result = await owner.caller.database.setExternalAccess({ id: db.id, enabled: false });
		expect(result.access).toMatchObject({ enabled: false, port: null, connectionString: null });
		expect(engine.deploys).toHaveLength(1);
		expect((await specOf(db.id)).ports[0]).not.toHaveProperty("publish");
		const entries = await audits("database.external_access");
		expect(entries.map((e) => e.metadata)).toContainEqual(
			expect.objectContaining({ enabled: false }),
		);
		expect((await owner.caller.database.connection({ id: db.id })).external).toBeNull();
		// Turning off what is already off writes nothing.
		const revision = (await owner.caller.service.get({ id: db.id })).currentRevision;
		await owner.caller.database.setExternalAccess({ id: db.id, enabled: false });
		expect((await owner.caller.service.get({ id: db.id })).currentRevision).toBe(revision);
		expect(engine.deploys).toHaveLength(1);
	});

	it("can still be turned off after the policy forbids publishing", async () => {
		const db = await create();
		await allow({ ports: true, allInterfaces: true });
		await owner.caller.database.setExternalAccess({ id: db.id, enabled: true });
		await allow({ ports: false, allInterfaces: false });
		const access = await owner.caller.database.externalAccess({ id: db.id });
		expect(access).toMatchObject({ enabled: true, canEnable: false });
		await owner.caller.database.setExternalAccess({ id: db.id, enabled: false });
		expect((await owner.caller.database.externalAccess({ id: db.id })).enabled).toBe(false);
	});

	it("is refused by the policy, and the refusal is audited without changing the spec", async () => {
		const db = await create();
		const revision = (await owner.caller.service.get({ id: db.id })).currentRevision;
		expect(
			await codeOf(() => owner.caller.database.setExternalAccess({ id: db.id, enabled: true })),
		).toBe("UNPROCESSABLE_CONTENT");
		await allow({ ports: true, allInterfaces: false });
		expect(
			await codeOf(() => owner.caller.database.setExternalAccess({ id: db.id, enabled: true })),
		).toBe("UNPROCESSABLE_CONTENT");
		expect((await owner.caller.service.get({ id: db.id })).currentRevision).toBe(revision);
		expect(engine.deploys).toHaveLength(0);
		expect(await audits("policy.violation")).toContainEqual(
			expect.objectContaining({
				metadata: expect.objectContaining({ attempted: "database.external_access" }),
			}),
		);
	});

	it("suggests a port that no other Berth service publishes on the server and refuses one that is taken", async () => {
		const db = await create();
		await allow({ ports: true, allInterfaces: true });
		const first = (await owner.caller.database.externalAccess({ id: db.id })).suggestedPort;
		await owner.caller.service.create({
			environmentId: envId,
			name: `holder-${++counter}`,
			spec: sampleSpec(nodeId, {
				ports: [
					{ container: 80, protocol: "tcp", publish: { hostPort: first, bindAddress: "0.0.0.0" } },
				],
			}),
		});
		expect((await owner.caller.database.externalAccess({ id: db.id })).suggestedPort).toBe(
			first + 1,
		);
		expect(
			await codeOf(() =>
				owner.caller.database.setExternalAccess({ id: db.id, enabled: true, port: first }),
			),
		).toBe("UNPROCESSABLE_CONTENT");
		await owner.caller.database.setExternalAccess({ id: db.id, enabled: true });
		expect((await specOf(db.id)).ports[0]?.publish?.hostPort).toBe(first + 1);
	});

	it("does not touch a stopped database, and tolerates a redeploy that cannot be queued", async () => {
		const db = await create();
		await allow({ ports: true, allInterfaces: true });
		await h.db.db.update(service).set({ desiredState: "stopped" }).where(eq(service.id, db.id));
		expect(
			await codeOf(() => owner.caller.database.setExternalAccess({ id: db.id, enabled: true })),
		).toBe("CONFLICT");
		expect((await owner.caller.database.externalAccess({ id: db.id })).disabledReason).toContain(
			"stopped",
		);
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, db.id));

		engine.rejectDeploy = new AppError("CONFLICT", "busy");
		const result = await owner.caller.database.setExternalAccess({ id: db.id, enabled: true });
		expect(result.access.enabled).toBe(true);
		expect(result).toMatchObject({ deploymentId: null, deployError: "busy" });
	});

	it("needs service:update and stays inside the organization", async () => {
		const db = await create();
		await allow({ ports: true, allInterfaces: true });
		expect(
			await codeOf(() => seeOnly.caller.database.setExternalAccess({ id: db.id, enabled: true })),
		).toBe("FORBIDDEN");
		expect(
			await codeOf(() => other.caller.database.setExternalAccess({ id: db.id, enabled: true })),
		).toBe("NOT_FOUND");
		expect(await codeOf(() => other.caller.database.externalAccess({ id: db.id }))).toBe(
			"NOT_FOUND",
		);
		await developer.caller.database.setExternalAccess({ id: db.id, enabled: true });
		expect((await owner.caller.database.externalAccess({ id: db.id })).enabled).toBe(true);
	});

	it("validates the port at the edge", async () => {
		const db = await create();
		await allow({ ports: true, allInterfaces: true });
		for (const port of [0, 80, 1023, 65_536, 1.5]) {
			expect(
				await codeOf(() =>
					owner.caller.database.setExternalAccess({ id: db.id, enabled: true, port }),
				),
			).toBe("BAD_REQUEST");
		}
	});
});
