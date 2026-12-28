import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, PASSWORD } from "../../../test/harness";

describe("org membership and invitations", () => {
	let h: Harness;
	let owner: Actor;
	let orgId: string;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Invites");
		owner = await h.addUser(orgId, "owner");
	});
	afterAll(async () => {
		await h.close();
	});

	it("invites a new person, who registers once with the invitation and lands in the right role", async () => {
		const invite = await owner.caller.org.invite({ email: "Priya@Example.com", role: "developer" });
		expect(invite.email).toBe("priya@example.com");
		const id = invite.inviteUrl.split("/invite/")[1] ?? "";
		expect(id.startsWith("inv_")).toBe(true);

		const preview = await h.anon.org.invitationPreview({ invitationId: id });
		expect(preview).toMatchObject({
			email: "priya@example.com",
			role: "developer",
			hasAccount: false,
		});

		expect(
			await codeOf(() =>
				h.anon.org.registerWithInvitation({ invitationId: id, name: "Priya", password: "short" }),
			),
		).toBe("BAD_REQUEST");
		const registered = await h.anon.org.registerWithInvitation({
			invitationId: id,
			name: "Priya Raman",
			password: PASSWORD,
		});
		expect(registered.organizationId).toBe(orgId);

		const cookie = await h.signIn("priya@example.com");
		const me = await h.callerWith({ cookie }).me.get();
		expect(me.org).toMatchObject({ id: orgId, role: "developer" });

		// Single use.
		expect(await codeOf(() => h.anon.org.invitationPreview({ invitationId: id }))).toBe(
			"NOT_FOUND",
		);
		expect(
			await codeOf(() =>
				h.anon.org.registerWithInvitation({ invitationId: id, name: "Again", password: PASSWORD }),
			),
		).toBe("NOT_FOUND");
		expect((await owner.caller.org.invitations({})).items).toEqual([]);
	});

	it("never exposes the join secret to people who can only list invitations", async () => {
		const invite = await owner.caller.org.invite({ email: "lena@example.com", role: "viewer" });
		const viewer = await h.addUser(orgId, "viewer");
		const listed = await viewer.caller.org.invitations({});
		expect(listed.items).toHaveLength(1);
		const secret = invite.inviteUrl.split("/invite/")[1] ?? "";
		expect(JSON.stringify(listed)).not.toContain(secret);
		expect(listed.items[0]?.ref).toBe(invite.ref);
		// A viewer may not revoke; an owner may, by ref.
		expect(await codeOf(() => viewer.caller.org.revokeInvitation({ ref: invite.ref }))).toBe(
			"FORBIDDEN",
		);
		await owner.caller.org.revokeInvitation({ ref: invite.ref });
		expect(await codeOf(() => h.anon.org.invitationPreview({ invitationId: secret }))).toBe(
			"NOT_FOUND",
		);
	});

	it("lets an existing account accept only an invitation addressed to its own email", async () => {
		const otherOrg = await h.createOrg("Other");
		const outsider = await h.addUser(otherOrg, "owner", "outsider");
		const invite = await owner.caller.org.invite({ email: outsider.email, role: "admin" });
		const id = invite.inviteUrl.split("/invite/")[1] ?? "";
		const stranger = await h.addUser(await h.createOrg("Stranger"), "owner", "stranger");
		expect(await codeOf(() => stranger.caller.org.acceptInvitation({ invitationId: id }))).toBe(
			"NOT_FOUND",
		);
		expect((await outsider.caller.me.pendingInvitations())[0]?.invitationId).toBe(id);
		await outsider.caller.org.acceptInvitation({ invitationId: id });
		const me = await h.callerWith({ cookie: outsider.cookie }).me.get();
		expect(me.orgs.map((o) => o.id).sort()).toEqual([orgId, otherOrg].sort());
	});

	it("refuses duplicate invitations and invitations for existing members", async () => {
		await owner.caller.org.invite({ email: "dup@example.com", role: "viewer" });
		expect(
			await codeOf(() => owner.caller.org.invite({ email: "dup@example.com", role: "viewer" })),
		).toBe("CONFLICT");
		expect(
			await codeOf(() => owner.caller.org.invite({ email: owner.email, role: "viewer" })),
		).toBe("CONFLICT");
		expect(
			await codeOf(() => owner.caller.org.invite({ email: "x@example.com", role: "rol_missing" })),
		).toBe("NOT_FOUND");
	});

	it("changes roles and removes members with audit entries, and detaches their sessions", async () => {
		const dev = await h.addUser(orgId, "developer");
		const changed = await owner.caller.org.setRole({ userId: dev.userId, role: "viewer" });
		expect(changed.role).toBe("viewer");
		expect(
			await codeOf(() => h.callerWith({ cookie: dev.cookie }).project.create({ name: "nope" })),
		).toBe("FORBIDDEN");
		await owner.caller.org.removeMember({ userId: dev.userId });
		expect(await codeOf(() => h.callerWith({ cookie: dev.cookie }).project.list({}))).toBe(
			"FORBIDDEN",
		);
		const roleAudit = await owner.caller.audit.list({ action: "member.role_change" });
		expect(roleAudit.items[0]?.metadata).toMatchObject({ from: "developer", to: "viewer" });
		expect(
			(await owner.caller.audit.list({ action: "member.remove" })).items.length,
		).toBeGreaterThan(0);
	});

	it("custom roles drive permissions and cannot be deleted while assigned", async () => {
		const role = await owner.caller.role.create({
			name: "Release manager",
			description: "Deploys only",
			permissions: ["service:read", "service:deploy"],
		});
		const rm = await h.addUser(orgId, role.id, "releaser");
		const caller = h.callerWith({ cookie: rm.cookie });
		expect(await codeOf(() => caller.service.list({}))).toBe("OK");
		expect(await codeOf(() => caller.project.list({}))).toBe("FORBIDDEN");
		expect(await codeOf(() => owner.caller.role.delete({ id: role.id }))).toBe("CONFLICT");
		const members = await owner.caller.org.members({});
		expect(members.items.find((m) => m.userId === rm.userId)?.roleLabel).toBe("Release manager");
		await owner.caller.role.update({ id: role.id, permissions: ["service:read"] });
		expect(await codeOf(() => caller.service.list({}))).toBe("OK");
		await owner.caller.org.removeMember({ userId: rm.userId });
		await owner.caller.role.delete({ id: role.id });
		expect((await owner.caller.role.list({})).builtin.map((r) => r.name)).toEqual([
			"owner",
			"admin",
			"developer",
			"viewer",
		]);
	});

	it("updates organization details but never the slug", async () => {
		const before = await owner.caller.org.get();
		const after = await owner.caller.org.update({ name: "Invites Inc" });
		expect(after.name).toBe("Invites Inc");
		expect(after.slug).toBe(before.slug);
		expect(await codeOf(() => owner.caller.org.update({}))).toBe("BAD_REQUEST");
	});
});
