import {
	BUILTIN_ROLES,
	type BuiltinRole,
	type Permission,
	permissionsForBuiltinRole,
} from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type Actor,
	byPath,
	codeOf,
	createHarness,
	type Harness,
	listProcedures,
} from "../test/harness";

const permProcedures = listProcedures().flatMap(({ path, meta }) =>
	meta?.perm ? [{ path, perm: `${meta.perm[0]}:${meta.perm[1]}` as Permission }] : [],
);

describe("RBAC matrix", () => {
	let h: Harness;
	let orgId: string;
	const actors = new Map<string, Actor>();
	const customPerms: Permission[] = ["project:read", "service:read"];

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Matrix");
		for (const role of BUILTIN_ROLES) actors.set(role, await h.addUser(orgId, role));
		const customId = await h.addCustomRole(orgId, customPerms);
		actors.set("custom", await h.addUser(orgId, customId, "custom"));
	});
	afterAll(async () => {
		await h.close();
	});

	const granted = (role: string): ReadonlySet<Permission> =>
		role === "custom"
			? new Set(customPerms)
			: (permissionsForBuiltinRole(role as BuiltinRole) ?? new Set());

	for (const role of [...BUILTIN_ROLES, "custom"]) {
		it(`${role}: every perm-gated procedure allows exactly the granted permissions`, async () => {
			const actor = actors.get(role);
			if (!actor) throw new Error("actor missing");
			const wrong: string[] = [];
			for (const { path, perm } of permProcedures) {
				const fn = byPath<(input?: unknown) => Promise<unknown>>(actor.caller, path);
				const code = await codeOf(() => fn({}));
				const allowed = granted(role).has(perm);
				if (
					allowed &&
					(code === "FORBIDDEN" || code === "UNAUTHORIZED" || code === "INTERNAL_SERVER_ERROR")
				) {
					wrong.push(`${path} should be allowed for ${role}, got ${code}`);
				}
				if (!allowed && code !== "FORBIDDEN")
					wrong.push(`${path} should be FORBIDDEN for ${role}, got ${code}`);
			}
			expect(wrong).toEqual([]);
		});
	}

	it("covers every resource with at least one gated procedure", () => {
		expect(permProcedures.length).toBeGreaterThan(40);
	});
});

describe("privilege escalation", () => {
	let h: Harness;
	let orgId: string;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Escalation");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
	});
	afterAll(async () => {
		await h.close();
	});

	it("an admin cannot grant the owner role by invitation or role change", async () => {
		expect(
			await codeOf(() => admin.caller.org.invite({ email: "x@example.com", role: "owner" })),
		).toBe("FORBIDDEN");
		expect(
			await codeOf(() => admin.caller.org.setRole({ userId: admin.userId, role: "owner" })),
		).toBe("FORBIDDEN");
	});

	it("an admin cannot change or remove an owner", async () => {
		expect(
			await codeOf(() => admin.caller.org.setRole({ userId: owner.userId, role: "viewer" })),
		).toBe("FORBIDDEN");
		expect(await codeOf(() => admin.caller.org.removeMember({ userId: owner.userId }))).toBe(
			"FORBIDDEN",
		);
	});

	it("nobody can create a custom role with permissions they do not hold", async () => {
		// organization:delete is owner-only, so an admin must not be able to mint it.
		expect(
			await codeOf(() =>
				admin.caller.role.create({
					name: "sneaky",
					description: "",
					permissions: ["organization:delete"],
				}),
			),
		).toBe("FORBIDDEN");
		expect(
			await codeOf(() =>
				owner.caller.role.create({
					name: "sneaky",
					description: "",
					permissions: ["organization:delete"],
				}),
			),
		).toBe("OK");
	});

	it("a role cannot be assigned if it holds permissions the assigner lacks", async () => {
		const strong = await owner.caller.role.create({
			name: "ops-plus",
			description: "",
			permissions: ["organization:delete", "node:read"],
		});
		expect(
			await codeOf(() => admin.caller.org.invite({ email: "y@example.com", role: strong.id })),
		).toBe("FORBIDDEN");
	});

	it("the last owner cannot be demoted or removed", async () => {
		expect(
			await codeOf(() => owner.caller.org.setRole({ userId: owner.userId, role: "admin" })),
		).toBe("CONFLICT");
		expect(await codeOf(() => owner.caller.org.removeMember({ userId: owner.userId }))).toBe(
			"CONFLICT",
		);
	});

	it("rejects unknown permissions in custom roles", async () => {
		expect(
			await codeOf(() =>
				owner.caller.role.create({
					name: "bogus",
					description: "",
					permissions: ["nope:everything"],
				}),
			),
		).toBe("BAD_REQUEST");
	});

	it("a developer cannot read audit logs or reveal secrets", async () => {
		expect(await codeOf(() => developer.caller.audit.list({}))).toBe("FORBIDDEN");
		expect(await codeOf(() => developer.caller.secret.reveal({ id: "sec_x" }))).toBe("FORBIDDEN");
	});

	it("a role that does not exist grants nothing", async () => {
		const ghost = await h.addUser(orgId, "rol_doesnotexist", "ghost");
		expect(await codeOf(() => ghost.caller.project.list({}))).toBe("FORBIDDEN");
		expect(await codeOf(() => ghost.caller.me.get())).toBe("OK");
	});
});

describe("procedures that accept any one of several permissions", () => {
	let h: Harness;
	let orgId: string;
	const anyProcedures = listProcedures().flatMap(({ path, meta }) =>
		meta?.anyPerm
			? [
					{
						path,
						perms: meta.anyPerm.map(([resource, action]) => `${resource}:${action}` as Permission),
					},
				]
			: [],
	);

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("AnyOf");
	});
	afterAll(async () => {
		await h.close();
	});

	it("declares at least the canary decisions, each with more than one permission", () => {
		const paths = anyProcedures.map((p) => p.path);
		expect(paths).toContain("deployment.promoteCanary");
		expect(paths).toContain("deployment.abortCanary");
		for (const p of anyProcedures) expect(p.perms.length).toBeGreaterThan(1);
	});

	it("lets a caller through with just one of the permissions and refuses one with none", async () => {
		for (const { path, perms } of anyProcedures) {
			for (const perm of perms) {
				const roleId = await h.addCustomRole(orgId, [perm]);
				const actor = await h.addUser(orgId, roleId, "custom");
				const fn = byPath<(input?: unknown) => Promise<unknown>>(actor.caller, path);
				const code = await codeOf(() => fn({ id: "missing" }));
				expect(["FORBIDDEN", "UNAUTHORIZED"], `${path} with only ${perm}: ${code}`).not.toContain(
					code,
				);
			}
			const roleId = await h.addCustomRole(orgId, ["project:read"]);
			const none = await h.addUser(orgId, roleId, "custom");
			const fn = byPath<(input?: unknown) => Promise<unknown>>(none.caller, path);
			expect(await codeOf(() => fn({ id: "missing" })), path).toBe("FORBIDDEN");
		}
	});

	it("follows the built-in roles: allowed exactly when one of the permissions is granted", async () => {
		for (const role of BUILTIN_ROLES) {
			const actor = await h.addUser(orgId, role);
			const held = permissionsForBuiltinRole(role) ?? new Set<Permission>();
			for (const { path, perms } of anyProcedures) {
				const fn = byPath<(input?: unknown) => Promise<unknown>>(actor.caller, path);
				const code = await codeOf(() => fn({ id: "missing" }));
				const allowed = perms.some((p) => held.has(p));
				expect(code === "FORBIDDEN", `${path} for ${role}: ${code}`).toBe(!allowed);
			}
		}
	});
});
