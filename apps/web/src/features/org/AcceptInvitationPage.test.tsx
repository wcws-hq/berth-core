import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { InvitationSummary } from "./AcceptInvitationPage";
import { invitationSignUpSchema } from "./invitation-model";

describe("InvitationSummary", () => {
	it("shows the organization, role and invited email", () => {
		render(
			<InvitationSummary
				invitation={{
					organizationName: "Halloran Supply",
					role: "developer",
					email: "maren@halloran.supply",
					expiresAt: "2030-01-01T00:00:00.000Z",
				}}
			>
				<button type="button">Accept</button>
			</InvitationSummary>,
		);
		expect(screen.getByRole("heading", { name: "Join Halloran Supply" })).toBeTruthy();
		expect(screen.getByText("developer")).toBeTruthy();
		expect(screen.getByText("maren@halloran.supply")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
	});
});

describe("invitationSignUpSchema", () => {
	it("needs a name and a matching password of at least 12 characters", () => {
		const ok = { name: "Maren", password: "twelve chars!", confirm: "twelve chars!" };
		expect(invitationSignUpSchema.safeParse(ok).success).toBe(true);
		expect(invitationSignUpSchema.safeParse({ ...ok, name: " " }).success).toBe(false);
		expect(invitationSignUpSchema.safeParse({ ...ok, confirm: "nope" }).success).toBe(false);
		expect(
			invitationSignUpSchema.safeParse({ ...ok, password: "short", confirm: "short" }).success,
		).toBe(false);
	});
});
