import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../test/harness";

describe("organization isolation", () => {
	let h: Harness;
	let a: Actor;
	let b: Actor;
	let ids: {
		project: string;
		env: string;
		service: string;
		secret: string;
		role: string;
		node: string;
	};

	beforeAll(async () => {
		h = await createHarness();
		const orgA = await h.createOrg("Alpha");
		const orgB = await h.createOrg("Beta");
		a = await h.addUser(orgA, "owner", "alpha");
		b = await h.addUser(orgB, "owner", "beta");
		const project = await a.caller.project.create({ name: "Shop" });
		const env = await a.caller.environment.create({ projectId: project.id, name: "Production" });
		const node = await h.addNode(orgA);
		const svc = await a.caller.service.create({
			environmentId: env.id,
			name: "web",
			spec: sampleSpec(node),
		});
		const secret = await a.caller.secret.create({
			environmentId: env.id,
			name: "DB_PASSWORD",
			value: "s3cret-value",
		});
		const role = await a.caller.role.create({
			name: "ops",
			description: "",
			permissions: ["project:read"],
		});
		ids = {
			project: project.id,
			env: env.id,
			service: svc.id,
			secret: secret.id,
			role: role.id,
			node,
		};
	});
	afterAll(async () => {
		await h.close();
	});

	it("org B cannot read org A resources by id", async () => {
		expect(await codeOf(() => b.caller.project.get({ id: ids.project }))).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.environment.get({ id: ids.env }))).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.service.get({ id: ids.service }))).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.role.get({ id: ids.role }))).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.service.revisions({ serviceId: ids.service }))).toBe(
			"NOT_FOUND",
		);
	});

	it("org B lists nothing of org A", async () => {
		expect((await b.caller.project.list({})).items).toEqual([]);
		expect((await b.caller.environment.list({})).items).toEqual([]);
		expect((await b.caller.service.list({})).items).toEqual([]);
		expect((await b.caller.secret.list({ environmentId: ids.env })).items).toEqual([]);
		expect((await b.caller.role.list({})).items).toEqual([]);
		expect((await b.caller.org.members({})).items.map((m) => m.userId)).toEqual([b.userId]);
	});

	it("org B cannot mutate org A resources", async () => {
		expect(await codeOf(() => b.caller.project.update({ id: ids.project, name: "hijacked" }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => b.caller.project.delete({ id: ids.project }))).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.environment.delete({ id: ids.env }))).toBe("NOT_FOUND");
		expect(
			await codeOf(() =>
				b.caller.service.update({ id: ids.service, spec: sampleSpec(ids.node, { replicas: 2 }) }),
			),
		).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.service.remove({ id: ids.service }))).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.secret.update({ id: ids.secret, value: "x" }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => b.caller.secret.delete({ id: ids.secret }))).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.role.delete({ id: ids.role }))).toBe("NOT_FOUND");
		expect(await codeOf(() => b.caller.org.setRole({ userId: a.userId, role: "viewer" }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => b.caller.org.removeMember({ userId: a.userId }))).toBe("NOT_FOUND");
	});

	it("org B cannot reveal org A secrets or create inside org A containers", async () => {
		expect(await codeOf(() => b.caller.secret.reveal({ id: ids.secret }))).toBe("NOT_FOUND");
		expect(
			await codeOf(() => b.caller.secret.create({ environmentId: ids.env, name: "X", value: "v" })),
		).toBe("NOT_FOUND");
		expect(
			await codeOf(() => b.caller.environment.create({ projectId: ids.project, name: "intruder" })),
		).toBe("NOT_FOUND");
		const bEnvProject = await b.caller.project.create({ name: "Mine" });
		const bEnv = await b.caller.environment.create({ projectId: bEnvProject.id, name: "dev" });
		// Org B may not target org A's node, even by guessing its id.
		const preflight = await b.caller.service.preflight({
			environmentId: bEnv.id,
			spec: sampleSpec(ids.node),
		});
		expect(preflight.violations.map((v) => v.code)).toContain("NODE_NOT_FOUND");
		expect(
			await codeOf(() =>
				b.caller.service.create({
					environmentId: bEnv.id,
					name: "steal",
					spec: sampleSpec(ids.node),
				}),
			),
		).toBe("UNPROCESSABLE_CONTENT");
	});

	it("org A's data is untouched after all of the above", async () => {
		const project = await a.caller.project.get({ id: ids.project });
		expect(project.name).toBe("Shop");
		expect((await a.caller.secret.reveal({ id: ids.secret })).value).toBe("s3cret-value");
	});

	it("audit logs are scoped to the caller's organization", async () => {
		const forB = await b.caller.audit.list({});
		expect(forB.items.every((e) => e.resourceId !== ids.project)).toBe(true);
		const forA = await a.caller.audit.list({});
		expect(forA.items.some((e) => e.resourceId === ids.project)).toBe(true);
	});

	it("a user in two organizations only acts in the active one", async () => {
		const dual = await h.addUser(a.orgId, "viewer", "dual");
		const orgB = b.orgId;
		await h.db.db
			.insert((await import("@wcws/db")).member)
			.values({ id: "mem_dualB", organizationId: orgB, userId: dual.userId, role: "owner" });
		const me = await dual.caller.me.get();
		expect(me.orgs).toHaveLength(2);
		expect(await codeOf(() => dual.caller.project.create({ name: "from-viewer" }))).toBe(
			"FORBIDDEN",
		);
		await dual.caller.me.setActiveOrg({ orgId: orgB });
		const after = h.callerWith({ cookie: dual.cookie });
		expect((await after.me.get()).org?.id).toBe(orgB);
		expect(await codeOf(() => after.project.create({ name: "from-owner" }))).toBe("OK");
		expect(await codeOf(() => dual.caller.me.setActiveOrg({ orgId: "org_nonexistent" }))).toBe(
			"NOT_FOUND",
		);
	});
});
