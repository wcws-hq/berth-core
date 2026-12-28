import { MAX_TAGS_PER_PROJECT } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";

describe("project tags", () => {
	let h: Harness;
	let owner: Actor;
	let developer: Actor;
	let viewer: Actor;
	let other: Actor;

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Tags");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
	});
	afterAll(async () => {
		await h.close();
	});

	it("creates, lists, renames, recolours and deletes tags", async () => {
		const prod = await owner.caller.tag.create({ name: "production", color: "red" });
		expect(prod).toMatchObject({ name: "production", color: "red", projectCount: 0 });
		const listed = await viewer.caller.tag.list({});
		expect(listed.items.map((t) => t.name)).toContain("production");

		const renamed = await owner.caller.tag.update({ id: prod.id, name: "prod", color: "teal" });
		expect(renamed).toMatchObject({ name: "prod", color: "teal" });
		const recoloured = await owner.caller.tag.update({ id: prod.id, color: "amber" });
		expect(recoloured).toMatchObject({ name: "prod", color: "amber" });

		await owner.caller.tag.delete({ id: prod.id });
		expect((await owner.caller.tag.list({})).items.map((t) => t.id)).not.toContain(prod.id);
		expect(await codeOf(() => owner.caller.tag.delete({ id: prod.id }))).toBe("NOT_FOUND");
		expect(await codeOf(() => owner.caller.tag.update({ id: prod.id, name: "x" }))).toBe(
			"NOT_FOUND",
		);
	});

	it("rejects duplicate names ignoring case, on create and on rename", async () => {
		const a = await owner.caller.tag.create({ name: "Frontend", color: "blue" });
		expect(await codeOf(() => owner.caller.tag.create({ name: "frontend", color: "red" }))).toBe(
			"CONFLICT",
		);
		expect(await codeOf(() => owner.caller.tag.create({ name: "FRONTEND", color: "red" }))).toBe(
			"CONFLICT",
		);
		const b = await owner.caller.tag.create({ name: "Backend", color: "green" });
		expect(await codeOf(() => owner.caller.tag.update({ id: b.id, name: "frontEND" }))).toBe(
			"CONFLICT",
		);
		// Renaming a tag to a different casing of its own name is fine.
		expect((await owner.caller.tag.update({ id: a.id, name: "FRONTEND" })).name).toBe("FRONTEND");
		// Another organization may use the same name.
		expect((await other.caller.tag.create({ name: "Frontend", color: "blue" })).name).toBe(
			"Frontend",
		);
	});

	it("validates the name and the palette", async () => {
		expect(await codeOf(() => owner.caller.tag.create({ name: "  ", color: "red" }))).toBe(
			"BAD_REQUEST",
		);
		expect(await codeOf(() => owner.caller.tag.create({ name: "<b>x</b>", color: "red" }))).toBe(
			"BAD_REQUEST",
		);
		expect(
			await codeOf(() =>
				owner.caller.tag.create({ name: "ok-name", color: "javascript:alert(1)" as never }),
			),
		).toBe("BAD_REQUEST");
		expect(
			await codeOf(() => owner.caller.tag.create({ name: "x".repeat(33), color: "red" })),
		).toBe("BAD_REQUEST");
	});

	it("replaces a project's tags, exposes them on project.get and project.list, and filters", async () => {
		const p1 = await owner.caller.project.create({ name: "Shop" });
		const p2 = await owner.caller.project.create({ name: "Blog" });
		const p3 = await owner.caller.project.create({ name: "Docs" });
		const web = await owner.caller.tag.create({ name: "web-assign", color: "violet" });
		const ops = await owner.caller.tag.create({ name: "ops-assign", color: "pink" });

		const set = await developer.caller.tag.setProjectTags({
			projectId: p1.id,
			tagIds: [web.id, ops.id, web.id],
		});
		expect(set.tags.map((t) => t.name)).toEqual(["ops-assign", "web-assign"]);
		await owner.caller.tag.setProjectTags({ projectId: p2.id, tagIds: [ops.id] });

		expect((await viewer.caller.project.get({ id: p1.id })).tags).toEqual([
			{ id: ops.id, name: "ops-assign", color: "pink" },
			{ id: web.id, name: "web-assign", color: "violet" },
		]);
		expect((await viewer.caller.project.get({ id: p3.id })).tags).toEqual([]);

		const all = await owner.caller.project.list({});
		const byName = Object.fromEntries(all.items.map((p) => [p.name, p.tags?.length]));
		expect(byName).toMatchObject({ Shop: 2, Blog: 1, Docs: 0 });

		const onlyWeb = await owner.caller.project.list({ tagIds: [web.id] });
		expect(onlyWeb.items.map((p) => p.name)).toEqual(["Shop"]);
		const anyOf = await owner.caller.project.list({ tagIds: [web.id, ops.id] });
		expect(anyOf.items.map((p) => p.name).sort()).toEqual(["Blog", "Shop"]);
		// A filtered project still lists all of its tags.
		expect(onlyWeb.items[0]?.tags).toHaveLength(2);

		// Replace semantics: the second call drops what it does not list; empty clears.
		await owner.caller.tag.setProjectTags({ projectId: p1.id, tagIds: [web.id] });
		expect((await owner.caller.project.get({ id: p1.id })).tags?.map((t) => t.id)).toEqual([
			web.id,
		]);
		await owner.caller.tag.setProjectTags({ projectId: p1.id, tagIds: [] });
		expect((await owner.caller.project.get({ id: p1.id })).tags).toEqual([]);
		expect((await owner.caller.project.list({ tagIds: [web.id] })).items).toEqual([]);

		// Deleting a tag removes it from the projects that carried it.
		await owner.caller.tag.delete({ id: ops.id });
		expect((await owner.caller.project.get({ id: p2.id })).tags).toEqual([]);
	});

	it("limits tags per project and requires every tag to exist in the organization", async () => {
		const project = await owner.caller.project.create({ name: "Many tags" });
		const tags = [];
		for (let i = 0; i < MAX_TAGS_PER_PROJECT + 1; i++) {
			tags.push(await owner.caller.tag.create({ name: `bulk-${i}`, color: "slate" }));
		}
		const ids = tags.map((t) => t.id);
		expect(
			await codeOf(() => owner.caller.tag.setProjectTags({ projectId: project.id, tagIds: ids })),
		).toBe("BAD_REQUEST");
		const ok = await owner.caller.tag.setProjectTags({
			projectId: project.id,
			tagIds: ids.slice(0, MAX_TAGS_PER_PROJECT),
		});
		expect(ok.tags).toHaveLength(MAX_TAGS_PER_PROJECT);

		expect(
			await codeOf(() =>
				owner.caller.tag.setProjectTags({ projectId: project.id, tagIds: ["tag_missing"] }),
			),
		).toBe("NOT_FOUND");
		// A failed replacement leaves the previous tags in place.
		expect((await owner.caller.project.get({ id: project.id })).tags).toHaveLength(
			MAX_TAGS_PER_PROJECT,
		);
	});

	it("isolates organizations: tags, projects and filters never cross", async () => {
		const mine = await owner.caller.project.create({ name: "Isolated" });
		const mineTag = await owner.caller.tag.create({ name: "mine-only", color: "green" });
		const theirs = await other.caller.project.create({ name: "Theirs" });
		const theirTag = await other.caller.tag.create({ name: "theirs-only", color: "red" });

		expect((await other.caller.tag.list({ limit: 200 })).items.map((t) => t.id)).not.toContain(
			mineTag.id,
		);
		expect(await codeOf(() => other.caller.tag.update({ id: mineTag.id, name: "stolen" }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => other.caller.tag.delete({ id: mineTag.id }))).toBe("NOT_FOUND");
		// Neither a foreign project nor a foreign tag can be used.
		expect(
			await codeOf(() => other.caller.tag.setProjectTags({ projectId: mine.id, tagIds: [] })),
		).toBe("NOT_FOUND");
		expect(
			await codeOf(() =>
				other.caller.tag.setProjectTags({ projectId: theirs.id, tagIds: [mineTag.id] }),
			),
		).toBe("NOT_FOUND");
		expect(
			await codeOf(() =>
				owner.caller.tag.setProjectTags({ projectId: mine.id, tagIds: [theirTag.id] }),
			),
		).toBe("NOT_FOUND");
		// Filtering by a foreign tag id matches nothing.
		expect((await owner.caller.project.list({ tagIds: [theirTag.id] })).items).toEqual([]);
	});

	it("enforces permissions: viewers read, developers and owners manage", async () => {
		expect(await codeOf(() => viewer.caller.tag.list({}))).toBe("OK");
		expect(await codeOf(() => viewer.caller.tag.create({ name: "nope", color: "red" }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => viewer.caller.tag.update({ id: "tag_x", name: "n" }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => viewer.caller.tag.delete({ id: "tag_x" }))).toBe("FORBIDDEN");
		expect(
			await codeOf(() => viewer.caller.tag.setProjectTags({ projectId: "prj_x", tagIds: [] })),
		).toBe("FORBIDDEN");
		expect(
			await codeOf(() => developer.caller.tag.create({ name: "dev-made", color: "red" })),
		).toBe("OK");
	});

	it("audits tag changes and assignments", async () => {
		const project = await owner.caller.project.create({ name: "Audited" });
		const t = await owner.caller.tag.create({ name: "audited-tag", color: "teal" });
		await owner.caller.tag.setProjectTags({ projectId: project.id, tagIds: [t.id] });
		await owner.caller.tag.delete({ id: t.id });
		const trail = await owner.caller.audit.list({ action: "project.tag", limit: 200 });
		const ops = trail.items
			.filter((e) => e.resourceId === t.id || e.resourceId === project.id)
			.map((e) => e.metadata?.op);
		expect(ops.sort()).toEqual(["assign", "create", "delete"]);
	});
});
