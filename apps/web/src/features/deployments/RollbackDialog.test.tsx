import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { RollbackDialog } from "./RollbackDialog";

const targets = {
	items: [
		{
			revisionId: "rev_3",
			revision: 3,
			note: "Rolled back to revision 1",
			deployedAt: "2026-01-02T00:00:00Z",
			successfulDeployments: 1,
			active: true,
		},
		{
			revisionId: "rev_2",
			revision: 2,
			note: "Bump replicas",
			deployedAt: "2026-01-01T12:00:00Z",
			successfulDeployments: 1,
			active: false,
		},
		{
			revisionId: "rev_1",
			revision: 1,
			note: "",
			deployedAt: "2026-01-01T00:00:00Z",
			successfulDeployments: 2,
			active: false,
		},
	],
	nextCursor: null,
};

const dialog = (onStarted = (_id: string) => {}) => (
	<RollbackDialog
		serviceId="svc_1"
		serviceName="storefront"
		open
		onOpenChange={() => {}}
		onStarted={onStarted}
	/>
);

describe("RollbackDialog", () => {
	it("explains that a rollback saves a copy of the old revision as the current settings", async () => {
		renderWithApi(dialog(), { "deployment.rollbackTargets": () => targets }, [
			"deployment:rollback",
		]);
		expect(await screen.findByText("Roll back storefront")).toBeTruthy();
		expect(
			screen.getByText(
				/Creates a new revision that copies the one you pick, saves it as the current settings/,
			),
		).toBeTruthy();
		expect(screen.getByText(/Later deploys keep the rolled-back settings/)).toBeTruthy();
	});

	it("queues the rollback of the revision picked and hands over the new deployment", async () => {
		const user = userEvent.setup();
		const started: string[] = [];
		const { callsTo } = renderWithApi(
			dialog((id) => started.push(id)),
			{
				"deployment.rollbackTargets": () => targets,
				"service.rollback": () => ({
					deploymentId: "dep_9",
					revisionId: "rev_4",
					revision: 4,
					status: "queued",
				}),
			},
			["deployment:rollback"],
		);
		await screen.findByText("Roll back to");
		// The running revision is not offered; the first other one is picked.
		await user.click(screen.getByRole("button", { name: "Roll back" }));
		await waitFor(() => expect(callsTo("service.rollback")).toHaveLength(1));
		expect(callsTo("service.rollback")[0]?.input).toEqual({ id: "svc_1", revisionId: "rev_2" });
		await waitFor(() => expect(started).toEqual(["dep_9"]));
	});

	it("shows the note of a revision a rollback created, so the history reads as it happened", async () => {
		const user = userEvent.setup();
		renderWithApi(dialog(), { "deployment.rollbackTargets": () => targets }, [
			"deployment:rollback",
		]);
		await user.click(await screen.findByRole("combobox"));
		expect(await screen.findByText("Revision #3: Rolled back to revision 1")).toBeTruthy();
		expect(screen.getByText("Running now")).toBeTruthy();
	});
});
