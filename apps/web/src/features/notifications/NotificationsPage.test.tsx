import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { NotificationsPage } from "./NotificationsPage";

const ALL = [
	"notification:read",
	"notification:create",
	"notification:update",
	"notification:delete",
	"notification:test",
];

const channel = {
	id: "nch_1",
	name: "Ops Slack",
	kind: "slack",
	enabled: true,
	host: "hooks.slack.com",
	settings: {},
	credentials: ["webhookUrl"],
	ruleCount: 1,
	lastDelivery: { status: "failed", at: "2026-01-01T00:00:00.000Z" },
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

const rule = {
	id: "nrl_1",
	channelId: "nch_1",
	name: "Prod failures",
	events: ["deployment.failed", "backup.failed", "node.offline"],
	scope: { projectIds: [], serviceIds: [] },
	thresholds: null,
	enabled: true,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

const delivery = {
	id: "ndl_1",
	channelId: "nch_1",
	channelName: "Ops Slack",
	event: "deployment.failed",
	title: "Deployment failed: api",
	status: "failed",
	attempts: 3,
	error: "The provider answered HTTP 500.",
	isTest: false,
	createdAt: "2026-01-01T00:00:00.000Z",
	lastAttemptAt: "2026-01-01T00:00:00.000Z",
	nextAttemptAt: null,
	deliveredAt: null,
};

const page = (items: unknown[]) => () => ({ items, nextCursor: null });

describe("NotificationsPage", () => {
	it("explains an empty organization and offers the first channel", async () => {
		renderWithApi(
			<NotificationsPage />,
			{
				"notification.channel.list": page([]),
				"notification.rule.list": page([]),
				"notification.delivery.list": page([]),
			},
			ALL,
		);
		expect(await screen.findByText("No notification channels yet")).toBeTruthy();
		expect(screen.getByText("Nothing has been sent yet")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Add channel" }).length).toBeGreaterThan(0);
	});

	it("lists channels with their rules and the delivery history", async () => {
		renderWithApi(
			<NotificationsPage />,
			{
				"notification.channel.list": page([channel]),
				"notification.rule.list": page([rule]),
				"notification.delivery.list": page([delivery]),
			},
			ALL,
		);
		expect(await screen.findByRole("region", { name: "Ops Slack" })).toBeTruthy();
		expect(await screen.findByText("Prod failures")).toBeTruthy();
		expect(screen.getByText("3 events")).toBeTruthy();
		expect(screen.getByText("Last delivery: failed")).toBeTruthy();
		expect(await screen.findByText("The provider answered HTTP 500.")).toBeTruthy();
		expect(screen.getByText("Deployment failed: api")).toBeTruthy();
	});

	it("shows the scrubbed error of a failed test inline", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<NotificationsPage />,
			{
				"notification.channel.list": page([channel]),
				"notification.rule.list": page([rule]),
				"notification.delivery.list": page([]),
				"notification.channel.test": () => ({
					ok: false,
					deliveryId: "ndl_2",
					error: "Slack answered 404: no_service",
				}),
			},
			ALL,
		);
		await user.click(await screen.findByRole("button", { name: "Test" }));
		expect(await screen.findByText("Slack answered 404: no_service")).toBeTruthy();
		expect(callsTo("notification.channel.test")[0]?.input).toEqual({ id: "nch_1" });
	});

	it("turns a channel off with the switch", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<NotificationsPage />,
			{
				"notification.channel.list": page([channel]),
				"notification.rule.list": page([]),
				"notification.delivery.list": page([]),
				"notification.channel.update": () => ({ ...channel, enabled: false }),
			},
			ALL,
		);
		await user.click(await screen.findByRole("switch", { name: "Ops Slack enabled" }));
		await waitFor(() => expect(callsTo("notification.channel.update")).toHaveLength(1));
		expect(callsTo("notification.channel.update")[0]?.input).toEqual({
			id: "nch_1",
			enabled: false,
		});
	});

	it("hides actions the caller may not use", async () => {
		renderWithApi(
			<NotificationsPage />,
			{
				"notification.channel.list": page([channel]),
				"notification.rule.list": page([rule]),
				"notification.delivery.list": page([]),
			},
			["notification:read"],
		);
		await screen.findByRole("region", { name: "Ops Slack" });
		expect(screen.queryByRole("button", { name: "Test" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Add channel" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Add rule" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Delete Ops Slack" })).toBeNull();
	});
});
