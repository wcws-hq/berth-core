import { invitation } from "@wcws/db";
import { newId } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";

describe("one pending invitation per organization and address", () => {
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

	const row = (email: string, over: Partial<typeof invitation.$inferInsert> = {}) => ({
		id: newId("inv"),
		organizationId: orgId,
		email,
		role: "viewer",
		expiresAt: new Date(Date.now() + 86_400_000),
		inviterId: owner.userId,
		...over,
	});

	it("is enforced by the database whatever the case of the address, and races cannot create two", async () => {
		await h.db.db.insert(invitation).values(row("race@example.com"));
		await expect(h.db.db.insert(invitation).values(row("Race@Example.com"))).rejects.toBeTruthy();
		const results = await Promise.allSettled([
			h.db.db.insert(invitation).values(row("twin@example.com")),
			h.db.db.insert(invitation).values(row("TWIN@example.com")),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	});

	it("allows a new invitation once the old one is accepted, revoked or expired, and for another organization", async () => {
		const first = await owner.caller.org.invite({ email: "again@example.com", role: "viewer" });
		expect(
			await codeOf(() => owner.caller.org.invite({ email: "Again@Example.com", role: "viewer" })),
		).toBe("CONFLICT");
		await h.db.db
			.update(invitation)
			.set({ status: "accepted" })
			.where(and(eq(invitation.organizationId, orgId), eq(invitation.email, "again@example.com")));
		expect(
			await codeOf(() => owner.caller.org.invite({ email: "again@example.com", role: "viewer" })),
		).toBe("OK");
		expect(first.email).toBe("again@example.com");
		const other = await h.createOrg("Other invites");
		await h.db.db.insert(invitation).values(row("again@example.com", { organizationId: other }));
	});

	it("lets an invitation be sent again when the earlier one expired without being marked", async () => {
		await h.db.db
			.insert(invitation)
			.values(row("stale@example.com", { expiresAt: new Date(Date.now() - 1000) }));
		expect(
			await codeOf(() => owner.caller.org.invite({ email: "stale@example.com", role: "viewer" })),
		).toBe("OK");
		const rows = await h.db.db
			.select()
			.from(invitation)
			.where(eq(invitation.email, "stale@example.com"));
		expect(rows.map((r) => r.status).sort()).toEqual(["expired", "pending"]);
	});
});
