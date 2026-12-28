import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import type { ChannelDto } from "./notification-model";
import { RuleDialog } from "./RuleDialog";

const PERMS = [
	"notification:read",
	"notification:create",
	"notification:update",
	"project:read",
	"service:read",
];

const channel: ChannelDto = {
	id: "nch_1",
	name: "Ops",
	kind: "slack",
	enabled: true,
	host: "hooks.slack.com",
	settings: {},
	credentials: ["webhookUrl"],
	ruleCount: 0,
	lastDelivery: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

const handlers = (extra: Record<string, (input: unknown) => unknown> = {}) => ({
	"project.list": () => ({ items: [{ id: "prj_1", name: "Acme" }], nextCursor: null }),
	"service.list": () => ({
		items: [{ id: "svc_1", name: "api", projectName: "Acme", environmentName: "production" }],
		nextCursor: null,
	}),
	...extra,
});

function open(extra: Record<string, (input: unknown) => unknown> = {}) {
	const onOpenChange = vi.fn();
	const api = renderWithApi(
		<RuleDialog open onOpenChange={onOpenChange} channel={channel} />,
		handlers(extra),
		PERMS,
	);
	return { ...api, onOpenChange };
}

describe("RuleDialog", () => {
	it("blocks an empty submit", async () => {
		const user = userEvent.setup();
		const { callsTo } = open();
		await user.click(screen.getByRole("button", { name: "Add rule" }));
		expect(await screen.findByText("Give the rule a name.")).toBeTruthy();
		expect(screen.getByText("Pick at least one event.")).toBeTruthy();
		expect(callsTo("notification.rule.create")).toHaveLength(0);
	});

	it("shows resource limits only when the threshold event is picked", async () => {
		const user = userEvent.setup();
		open();
		expect(screen.queryByText("Resource limits")).toBeNull();
		await user.click(screen.getByRole("checkbox", { name: /Node resource limit crossed/ }));
		expect(screen.getByText("Resource limits")).toBeTruthy();
		expect((screen.getByLabelText("CPU") as HTMLInputElement).value).toBe("90");
		expect((screen.getByLabelText("For") as HTMLInputElement).value).toBe("10");
	});

	it("does not accept an empty Selected scope", async () => {
		const user = userEvent.setup();
		const { callsTo } = open();
		await user.type(screen.getByLabelText(/^Name/), "Prod");
		await user.click(screen.getByRole("checkbox", { name: /Deployment failed/ }));
		await user.click(screen.getByRole("radio", { name: /Selected/ }));
		await user.click(screen.getByRole("button", { name: "Add rule" }));
		expect(await screen.findByText(/Pick at least one project or service/)).toBeTruthy();
		expect(callsTo("notification.rule.create")).toHaveLength(0);
		expect(screen.getByText(/Node events are not tied to a project/)).toBeTruthy();
	});

	it("creates a rule limited to a project", async () => {
		const user = userEvent.setup();
		const { callsTo, onOpenChange } = open({
			"notification.rule.create": (input) => ({ ...(input as object), id: "nrl_1", name: "Prod" }),
		});
		await user.type(screen.getByLabelText(/^Name/), "Prod");
		await user.click(screen.getByRole("checkbox", { name: /Deployment failed/ }));
		await user.click(screen.getByRole("radio", { name: /Selected/ }));
		await user.click(await screen.findByRole("checkbox", { name: "Acme" }));
		await user.click(screen.getByRole("button", { name: "Add rule" }));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(callsTo("notification.rule.create")[0]?.input).toEqual({
			channelId: "nch_1",
			name: "Prod",
			events: ["deployment.failed"],
			scope: { projectIds: ["prj_1"], serviceIds: [] },
			thresholds: null,
			enabled: true,
		});
	});
});
