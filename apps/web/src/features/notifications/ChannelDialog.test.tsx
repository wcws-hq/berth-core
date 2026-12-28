import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ChannelDialog } from "./ChannelDialog";
import type { ChannelDto } from "./notification-model";

const PERMS = ["notification:read", "notification:create", "notification:update", "settings:read"];
const policy = (allowPrivateNotificationTargets: boolean) => () => ({
	allowPrivateNotificationTargets,
});

const base: ChannelDto = {
	id: "nch_1",
	name: "Ops",
	kind: "gotify",
	enabled: true,
	host: "push.lan:8080",
	settings: { baseUrl: "http://push.lan:8080" },
	credentials: ["token"],
	ruleCount: 0,
	lastDelivery: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

function open(handlers: Record<string, (input: unknown) => unknown>, channel?: ChannelDto) {
	const onOpenChange = vi.fn();
	const api = renderWithApi(
		<ChannelDialog open onOpenChange={onOpenChange} {...(channel ? { channel } : {})} />,
		{ "settings.get": policy(false), ...handlers },
		PERMS,
	);
	return { ...api, onOpenChange };
}

describe("ChannelDialog", () => {
	it("blocks an empty submit and shows what is missing", async () => {
		const user = userEvent.setup();
		const { callsTo } = open({});
		await user.click(screen.getByRole("button", { name: "Add channel" }));
		expect(await screen.findByText("Give the channel a name.")).toBeTruthy();
		expect(screen.getByText("Paste the webhook URL.")).toBeTruthy();
		expect(callsTo("notification.channel.create")).toHaveLength(0);
	});

	it("creates a Slack channel with the exact settings", async () => {
		const user = userEvent.setup();
		const { callsTo, onOpenChange } = open({
			"notification.channel.create": (input) => ({
				...(input as object),
				id: "nch_9",
				name: "Alerts",
			}),
		});
		await user.type(screen.getByLabelText(/^Name/), "Alerts");
		await user.type(
			screen.getByLabelText(/^Webhook URL/),
			"https://hooks.slack.com/services/T0/B0/abc",
		);
		await user.click(screen.getByRole("button", { name: "Add channel" }));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(callsTo("notification.channel.create")[0]?.input).toEqual({
			name: "Alerts",
			enabled: true,
			settings: { kind: "slack", webhookUrl: "https://hooks.slack.com/services/T0/B0/abc" },
		});
	});

	it("generates a long signing secret for a webhook and explains the signature", async () => {
		const user = userEvent.setup();
		open({});
		await user.click(screen.getByRole("button", { name: /Webhook/ }));
		await user.click(screen.getByRole("button", { name: "Generate" }));
		const secret = screen.getByLabelText(/^Signing secret/);
		expect((secret as HTMLInputElement).value).toMatch(/^[0-9a-f]{64}$/);
		expect(screen.getByText(/x-wcws-signature: sha256=<hex>/)).toBeTruthy();
	});

	it("warns about private targets when the policy forbids them", async () => {
		const user = userEvent.setup();
		open({});
		await user.click(screen.getByRole("button", { name: /ntfy/ }));
		expect(await screen.findByText(/Allow private notification\s+targets/)).toBeTruthy();
		expect(screen.getByRole("link", { name: "Policy settings" }).getAttribute("href")).toBe(
			"/settings/policy",
		);
	});

	it("hides the password and keeps the acknowledgement for unencrypted email", () => {
		open(
			{},
			{
				...base,
				kind: "email",
				host: "relay.lan:25",
				settings: {
					host: "relay.lan",
					port: 25,
					encryption: "none",
					allowInsecure: true,
					from: "a@example.com",
					to: ["b@example.com"],
				},
				credentials: [],
			},
		);
		expect(screen.queryByLabelText(/^Password/)).toBeNull();
		expect(screen.getByRole("checkbox", { name: /Send without encryption/ })).toBeTruthy();
	});

	it("requires the token again when the host changes, then sends only what changed", async () => {
		const user = userEvent.setup();
		const { callsTo, onOpenChange } = open(
			{
				"notification.channel.update": () => ({ ...base, name: "Ops" }),
			},
			base,
		);
		const url = screen.getByLabelText(/^Base URL/);
		await user.clear(url);
		await user.type(url, "https://gotify.example.com");
		await user.click(screen.getByRole("button", { name: "Save changes" }));
		expect(await screen.findByText(/enter the application token again/)).toBeTruthy();
		expect(callsTo("notification.channel.update")).toHaveLength(0);

		await user.type(screen.getByLabelText(/^Application token/), "rotated-token");
		await user.click(screen.getByRole("button", { name: "Save changes" }));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(callsTo("notification.channel.update")[0]?.input).toEqual({
			id: "nch_1",
			settings: { kind: "gotify", baseUrl: "https://gotify.example.com", token: "rotated-token" },
		});
	});

	it("closes without a request when nothing changed", async () => {
		const user = userEvent.setup();
		const { callsTo, onOpenChange } = open({}, base);
		await user.click(screen.getByRole("button", { name: "Save changes" }));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(callsTo("notification.channel.update")).toHaveLength(0);
	});
});
