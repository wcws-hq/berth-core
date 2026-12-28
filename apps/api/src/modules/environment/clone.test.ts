import { deployment, environment, secret, service } from "@wcws/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";

const SECRET_VALUE = "env-clone-s3cret-5521";

describe("environment.clone", () => {
	let h: Harness;
	let owner: Actor;
	let developer: Actor;
	let viewer: Actor;
	let envOnly: Actor;
	let other: Actor;
	let orgId: string;
	let nodeId: string;
	let projectId: string;
	let secondProjectId: string;
	let prod: string;

	const servicesOf = async (environmentId: string) =>
		(await owner.caller.service.list({ environmentId, limit: 200 })).items;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Env clone");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		envOnly = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["project:read", "environment:read", "environment:create"]),
			"envonly",
		);
		nodeId = await h.addNode(orgId);
		projectId = (await owner.caller.project.create({ name: "Storefront" })).id;
		secondProjectId = (await owner.caller.project.create({ name: "Internal tools" })).id;
		prod = (await owner.caller.environment.create({ projectId, name: "Production" })).id;
		await owner.caller.secret.create({
			environmentId: prod,
			name: "DB_PASS",
			value: SECRET_VALUE,
		});
		await owner.caller.service.create({
			environmentId: prod,
			name: "web",
			spec: sampleSpec(nodeId, {
				domains: [{ host: "store.example.com", port: 80 }],
				secretEnv: [{ name: "DB_PASSWORD", secretName: "DB_PASS" }],
				env: { MODE: "production" },
			}) as never,
		});
		await owner.caller.service.create({
			environmentId: prod,
			name: "worker",
			spec: sampleSpec(nodeId, { exposure: "internal", replicas: 2 }) as never,
		});
		const preview = await owner.caller.service.create({
			environmentId: prod,
			name: "web-pr-12",
			spec: sampleSpec(nodeId) as never,
		});
		const web = (await servicesOf(prod)).find((s) => s.name === "web");
		await h.db.db
			.update(service)
			.set({ previewOfId: web?.id, previewNumber: 12 })
			.where(eq(service.id, preview.id));
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
	});
	afterAll(async () => {
		await h.close();
	});

	it("copies every non-preview service, regenerates clashing domains and deploys nothing", async () => {
		const out = await developer.caller.environment.clone({ id: prod, name: "QA" });
		expect(out.environment).toMatchObject({
			name: "QA",
			slug: "qa",
			projectId,
			podSecurity: "restricted",
		});
		expect(out.services.map((s) => s.name).sort()).toEqual(["web", "worker"]);
		const web = out.services.find((s) => s.name === "web");
		expect(web).toMatchObject({
			environmentId: out.environment.id,
			domainClashes: [
				{ from: "store.example.com", to: "store-copy.example.com", certificateDropped: false },
			],
			missingSecrets: ["DB_PASS"],
			needsSecrets: true,
		});
		expect(out.services.find((s) => s.name === "worker")).toMatchObject({
			missingSecrets: [],
			needsSecrets: false,
		});

		const copied = await servicesOf(out.environment.id);
		expect(copied.map((s) => s.name).sort()).toEqual(["web", "worker"]);
		const spec = (await owner.caller.service.get({ id: web?.id ?? "" })).spec;
		expect(spec.env).toEqual({ MODE: "production" });
		expect(spec.secretEnv).toEqual([{ name: "DB_PASSWORD", secretName: "DB_PASS" }]);
		expect(spec.domains[0]?.host).toBe("store-copy.example.com");

		// No secrets, no deployments, nothing but revision 1.
		expect(
			await h.db.db.select().from(secret).where(eq(secret.environmentId, out.environment.id)),
		).toEqual([]);
		for (const s of out.services) {
			expect(await h.db.db.select().from(deployment).where(eq(deployment.serviceId, s.id))).toEqual(
				[],
			);
			expect((await owner.caller.service.revisions({ serviceId: s.id })).items).toHaveLength(1);
		}
		const everything = JSON.stringify([
			out,
			await owner.caller.audit.list({ limit: 200 }),
			await owner.caller.service.get({ id: web?.id ?? "" }),
		]);
		expect(everything).not.toContain(SECRET_VALUE);

		const trail = await owner.caller.audit.list({
			action: "environment.clone",
			resourceId: out.environment.id,
		});
		expect(trail.items[0]?.metadata).toMatchObject({
			sourceEnvironmentId: prod,
			includeServices: true,
		});
		// The source is untouched.
		expect((await servicesOf(prod)).map((s) => s.name).sort()).toEqual([
			"web",
			"web-pr-12",
			"worker",
		]);
	});

	it("a second clone steps over the first one's hosts", async () => {
		const out = await owner.caller.environment.clone({ id: prod, name: "QA 2" });
		const web = out.services.find((s) => s.name === "web");
		expect(web?.domainClashes[0]?.to).toBe("store-copy-2.example.com");
	});

	it("can clone into another project, or without services", async () => {
		const elsewhere = await owner.caller.environment.clone({
			id: prod,
			name: "Tools prod",
			projectId: secondProjectId,
			includeServices: false,
		});
		expect(elsewhere.environment.projectId).toBe(secondProjectId);
		expect(elsewhere.services).toEqual([]);
		expect(await servicesOf(elsewhere.environment.id)).toEqual([]);
	});

	it("rejects a taken slug, an unknown project and bad input", async () => {
		expect(await codeOf(() => owner.caller.environment.clone({ id: prod, name: "QA" }))).toBe(
			"CONFLICT",
		);
		expect(
			await codeOf(() =>
				owner.caller.environment.clone({ id: prod, name: "X", projectId: "prj_none" }),
			),
		).toBe("NOT_FOUND");
		expect(await codeOf(() => owner.caller.environment.clone({ id: "env_none", name: "X" }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => owner.caller.environment.clone({ id: prod, name: " " }))).toBe(
			"BAD_REQUEST",
		);
		expect(
			await codeOf(() => owner.caller.environment.clone({ id: prod, name: "Y", slug: "Bad Slug" })),
		).toBe("BAD_REQUEST");
	});

	it("is all or nothing: one service the policy refuses rolls everything back", async () => {
		const project = await owner.caller.project.create({ name: "Atomic" });
		const source = await owner.caller.environment.create({ projectId: project.id, name: "Source" });
		await owner.caller.service.create({
			environmentId: source.id,
			name: "small",
			spec: sampleSpec(nodeId) as never,
		});
		await owner.caller.service.create({
			environmentId: source.id,
			name: "large",
			spec: sampleSpec(nodeId, { replicas: 5 }) as never,
		});
		await owner.caller.settings.update({ maxReplicas: 3 });
		try {
			await expect(
				owner.caller.environment.clone({ id: source.id, name: "Atomic copy" }),
			).rejects.toThrow(/large/);
			expect(
				await codeOf(() => owner.caller.environment.clone({ id: source.id, name: "Atomic copy" })),
			).toBe("UNPROCESSABLE_CONTENT");
			const environments = await owner.caller.environment.list({
				projectId: project.id,
				limit: 200,
			});
			expect(environments.items.map((e) => e.name)).toEqual(["Source"]);
			expect(
				await h.db.db.select().from(environment).where(eq(environment.slug, "atomic-copy")),
			).toEqual([]);
			const trail = await owner.caller.audit.list({ action: "policy.violation", limit: 200 });
			expect(trail.items.some((e) => e.metadata?.attempted === "environment.clone")).toBe(true);
		} finally {
			await owner.caller.settings.update({ maxReplicas: null });
		}
	});

	it("keeps the pod security profile and honours the policy that guards it", async () => {
		await owner.caller.settings.update({ allowBaselineProfile: true });
		const project = await owner.caller.project.create({ name: "Legacy" });
		const baseline = await owner.caller.environment.create({
			projectId: project.id,
			name: "Baseline",
			podSecurity: "baseline",
		});
		const ok = await owner.caller.environment.clone({
			id: baseline.id,
			name: "Baseline 2",
			includeServices: false,
		});
		expect(ok.environment.podSecurity).toBe("baseline");
		await owner.caller.settings.update({ allowBaselineProfile: false });
		expect(
			await codeOf(() =>
				owner.caller.environment.clone({
					id: baseline.id,
					name: "Baseline 3",
					includeServices: false,
				}),
			),
		).toBe("UNPROCESSABLE_CONTENT");
	});

	it("never crosses organizations", async () => {
		expect(await codeOf(() => other.caller.environment.clone({ id: prod, name: "Stolen" }))).toBe(
			"NOT_FOUND",
		);
		const theirProject = await other.caller.project.create({ name: "Theirs" });
		const theirEnv = await other.caller.environment.create({
			projectId: theirProject.id,
			name: "Production",
		});
		expect(
			await codeOf(() =>
				owner.caller.environment.clone({ id: theirEnv.id, name: "Stolen", projectId }),
			),
		).toBe("NOT_FOUND");
		expect(
			await codeOf(() =>
				other.caller.environment.clone({ id: theirEnv.id, name: "Into mine", projectId }),
			),
		).toBe("NOT_FOUND");
		expect(
			await codeOf(() =>
				owner.caller.environment.clone({
					id: prod,
					name: "Into theirs",
					projectId: theirProject.id,
				}),
			),
		).toBe("NOT_FOUND");
	});

	it("needs environment:create, plus service:create to copy services", async () => {
		expect(await codeOf(() => viewer.caller.environment.clone({ id: prod, name: "Nope" }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => envOnly.caller.environment.clone({ id: prod, name: "Nope" }))).toBe(
			"FORBIDDEN",
		);
		const empty = await envOnly.caller.environment.clone({
			id: prod,
			name: "Env only",
			includeServices: false,
		});
		expect(empty.services).toEqual([]);
	});
});
