import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";

describe("project list", () => {
	let h: Harness;
	let owner: Actor;

	beforeAll(async () => {
		h = await createHarness();
		owner = await h.addUser(await h.createOrg("Projects"), "owner");
	});
	afterAll(async () => {
		await h.close();
	});

	it("counts each project's own environments", async () => {
		const a = await owner.caller.project.create({ name: "Alpha" });
		const b = await owner.caller.project.create({ name: "Beta" });
		await owner.caller.project.create({ name: "Empty" });
		await owner.caller.environment.create({ projectId: a.id, name: "prod" });
		await owner.caller.environment.create({ projectId: a.id, name: "staging" });
		await owner.caller.environment.create({ projectId: b.id, name: "prod" });
		const counts = Object.fromEntries(
			(await owner.caller.project.list({})).items.map((p) => [p.name, p.environmentCount]),
		);
		expect(counts).toEqual({ Alpha: 2, Beta: 1, Empty: 0 });
	});
});

describe("project.createWithEnvironment", () => {
	let h: Harness;
	let orgId: string;
	let owner: Actor;
	let outsider: Actor;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Guided");
		owner = await h.addUser(orgId, "owner");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
	});
	afterAll(async () => {
		await h.close();
	});

	it("creates the project and a production environment together and audits both", async () => {
		const made = await owner.caller.project.createWithEnvironment({ name: "Storefront" });
		expect(made.project).toMatchObject({ name: "Storefront", slug: "storefront" });
		expect(made.environment).toMatchObject({
			projectId: made.project.id,
			name: "production",
			slug: "production",
		});
		const environments = await owner.caller.environment.list({ projectId: made.project.id });
		expect(environments.items.map((e) => e.id)).toEqual([made.environment.id]);
		const created = await owner.caller.audit.list({ action: "project.create" });
		expect(created.items.some((e) => e.resourceId === made.project.id)).toBe(true);
		const env = await owner.caller.audit.list({ action: "environment.create" });
		expect(env.items.some((e) => e.resourceId === made.environment.id)).toBe(true);
	});

	it("takes an environment name and a slug when given", async () => {
		const made = await owner.caller.project.createWithEnvironment({
			name: "Blog",
			slug: "my-blog",
			environmentName: "staging",
		});
		expect(made.project.slug).toBe("my-blog");
		expect(made.environment).toMatchObject({ name: "staging", slug: "staging" });
	});

	it("leaves nothing behind when the project slug is already taken", async () => {
		await owner.caller.project.create({ name: "Taken", slug: "taken" });
		const before = (await owner.caller.project.list({ limit: 100 })).items.length;
		expect(
			await codeOf(() =>
				owner.caller.project.createWithEnvironment({ name: "Other", slug: "taken" }),
			),
		).toBe("CONFLICT");
		expect((await owner.caller.project.list({ limit: 100 })).items).toHaveLength(before);
	});

	it("needs both project:create and environment:create", async () => {
		const before = (await owner.caller.project.list({ limit: 100 })).items.length;
		const projectOnly = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["project:create", "project:read"]),
			"project-only",
		);
		expect(
			await codeOf(() => projectOnly.caller.project.createWithEnvironment({ name: "Half" })),
		).toBe("FORBIDDEN");
		const environmentOnly = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["environment:create", "environment:read"]),
			"environment-only",
		);
		expect(
			await codeOf(() => environmentOnly.caller.project.createWithEnvironment({ name: "Half" })),
		).toBe("FORBIDDEN");
		expect((await owner.caller.project.list({ limit: 100 })).items).toHaveLength(before);

		const both = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, [
				"project:create",
				"environment:create",
				"project:read",
				"environment:read",
			]),
			"both",
		);
		const made = await both.caller.project.createWithEnvironment({ name: "Whole" });
		expect(made.environment.name).toBe("production");
	});

	it("creates inside the caller's own organization only", async () => {
		const made = await outsider.caller.project.createWithEnvironment({ name: "Their own" });
		expect(await codeOf(() => owner.caller.project.get({ id: made.project.id }))).toBe("NOT_FOUND");
		expect(await codeOf(() => owner.caller.environment.get({ id: made.environment.id }))).toBe(
			"NOT_FOUND",
		);
		const mine = await owner.caller.project.list({ limit: 100 });
		expect(mine.items.some((p) => p.id === made.project.id)).toBe(false);
	});

	it("refuses callers who are not signed in", async () => {
		expect(await codeOf(() => h.anon.project.createWithEnvironment({ name: "Nobody" }))).toBe(
			"UNAUTHORIZED",
		);
	});
});
