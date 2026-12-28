import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";

describe("a domain may not shadow another service's route", () => {
	let h: Harness;
	let owner: Actor;
	let envId: string;
	let nodeId: string;
	let counter = 0;

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Shadow");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Shadow" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
	});
	afterAll(async () => {
		await h.close();
	});

	const domain = (host: string, path = "/") => ({ host, port: 80, path, https: false });
	const create = (host: string, path = "/", name = `svc-${++counter}`) =>
		owner.caller.service.create({
			environmentId: envId,
			name,
			spec: sampleSpec(nodeId, { domains: [domain(host, path)] }),
		});
	const refusal = async (fn: () => Promise<unknown>) => {
		try {
			await fn();
		} catch (e) {
			return e instanceof Error ? e.message : String(e);
		}
		return "";
	};

	it("refuses a longer path on a host another service serves at a shorter one, without saying whose it is", async () => {
		await create("capture.example.com", "/", "the-victim-service");
		const message = await refusal(() => create("capture.example.com", "/login"));
		expect(message).toContain("DOMAIN_SHADOWS_ROUTE".length > 0 ? "domains.0.path" : "");
		expect(message).toMatch(/take over part of a route that another service already serves/);
		expect(message).not.toContain("the-victim-service");
		expect(await refusal(() => create("capture.example.com", "/a/b/c"))).toMatch(/take over/);
	});

	it("still refuses the exact same host and path as before", async () => {
		await create("same.example.com", "/api");
		expect(await refusal(() => create("same.example.com", "/api"))).toMatch(
			/already used by another service/,
		);
	});

	it("allows a shorter path, another host and a sibling path that is not under it", async () => {
		// A shorter path next to a longer one is fine: the other service keeps its own, longer, route.
		await create("split.example.com", "/api");
		await create("split.example.com", "/");
		// Siblings that are not under each other, and the same path on another host.
		await create("sibling.example.com", "/api");
		await create("sibling.example.com", "/app");
		await create("sibling.example.com", "/apple");
		await create("other.example.com", "/login");
		// Anything under a path another service serves is refused, here under both "/" and "/api".
		expect(await refusal(() => create("split.example.com", "/api/v2"))).toMatch(/take over/);
		expect(await refusal(() => create("split.example.com", "/apple"))).toMatch(/take over/);
	});

	it("lets one service hold several paths of its own host", async () => {
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name: `own-${++counter}`,
			spec: sampleSpec(nodeId, {
				domains: [domain("own.example.com", "/"), domain("own.example.com", "/admin")],
			}),
		});
		expect(svc.spec.domains).toHaveLength(2);
	});

	it("is switched off by the organization policy, and then allows the split", async () => {
		await create("policy.example.com", "/");
		expect(await refusal(() => create("policy.example.com", "/login"))).toMatch(/take over/);
		await owner.caller.settings.update({ allowDomainPathSplit: true });
		await create("policy.example.com", "/login");
		await owner.caller.settings.update({ allowDomainPathSplit: false });
	});

	it("checks only new domains on update, so a route that already exists keeps working", async () => {
		await owner.caller.settings.update({ allowDomainPathSplit: true });
		await create("keep.example.com", "/");
		const split = await create("keep.example.com", "/login");
		await owner.caller.settings.update({ allowDomainPathSplit: false });
		// An unrelated change to the service that already overlaps is not refused.
		const updated = await owner.caller.service.update({
			id: split.id,
			spec: sampleSpec(nodeId, {
				domains: [domain("keep.example.com", "/login")],
				replicas: 2,
			}),
		});
		expect(updated.spec.replicas).toBe(2);
		// Adding another overlapping path is a new overlap.
		expect(
			await refusal(() =>
				owner.caller.service.update({
					id: split.id,
					spec: sampleSpec(nodeId, {
						domains: [domain("keep.example.com", "/login"), domain("keep.example.com", "/pay")],
					}),
				}),
			),
		).toMatch(/take over/);
	});
});
