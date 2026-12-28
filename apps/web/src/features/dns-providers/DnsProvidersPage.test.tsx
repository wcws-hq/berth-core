import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { DnsProvidersPage } from "./DnsProvidersPage";

const provider = {
	id: "dns_1",
	name: "Prod zones",
	kind: "cloudflare" as const,
	usedBy: [{ id: "svc_1", name: "shop" }],
	lastTest: { at: "2030-01-02T00:00:00.000Z", ok: false, message: "The token was rejected." },
	createdAt: "2030-01-01T00:00:00.000Z",
	updatedAt: "2030-01-01T00:00:00.000Z",
};

const list = (items: unknown[]) => () => ({ items, nextCursor: null });
const READ = ["dnsProvider:read"] as const;
const ALL = [
	...READ,
	"dnsProvider:create",
	"dnsProvider:update",
	"dnsProvider:delete",
	"dnsProvider:test",
] as const;

describe("DnsProvidersPage", () => {
	it("explains wildcards and the Kubernetes limit, and lists providers without credentials", async () => {
		renderWithApi(<DnsProvidersPage />, { "dnsProvider.list": list([provider]) }, READ);
		expect(await screen.findByText("Prod zones")).toBeTruthy();
		expect(screen.getByText(/wildcard certificate \(\*\.example\.com\)/i)).toBeTruthy();
		expect(screen.getByText(/Docker nodes only/)).toBeTruthy();
		expect(screen.getByText("The token was rejected.")).toBeTruthy();
		expect(screen.getByText("shop")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Add DNS provider/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Test / })).toBeNull();
	});

	it("shows a designed empty state with the add action", async () => {
		renderWithApi(<DnsProvidersPage />, { "dnsProvider.list": list([]) }, ALL);
		expect(await screen.findByText("No DNS providers yet")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Add DNS provider" }).length).toBeGreaterThan(0);
	});

	it("runs the test and shows the stored result when the list reloads", async () => {
		const user = userEvent.setup();
		let tested = false;
		const { callsTo } = renderWithApi(
			<DnsProvidersPage />,
			{
				"dnsProvider.list": () => ({
					items: [
						tested
							? {
									...provider,
									lastTest: { ...provider.lastTest, ok: true, message: "2 zones visible" },
								}
							: provider,
					],
					nextCursor: null,
				}),
				"dnsProvider.test": () => {
					tested = true;
					return { ok: true, message: "2 zones visible" };
				},
			},
			ALL,
		);
		await user.click(await screen.findByRole("button", { name: "Test Prod zones" }));
		expect(await screen.findByText("Credentials work")).toBeTruthy();
		expect(screen.getByText("2 zones visible")).toBeTruthy();
		expect(callsTo("dnsProvider.test")[0]?.input).toEqual({ id: "dns_1" });
	});

	it("keeps the delete dialog open with the API's in-use message", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<DnsProvidersPage />,
			{
				"dnsProvider.list": list([provider]),
				"dnsProvider.delete": () => {
					throw new Error("DNS provider is used by: shop");
				},
			},
			ALL,
		);
		await user.click(await screen.findByRole("button", { name: "Delete Prod zones" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/still issues certificates for shop/)).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Delete provider" }));
		expect(await within(dialog).findByText("DNS provider is used by: shop")).toBeTruthy();
		expect(callsTo("dnsProvider.delete")[0]?.input).toEqual({ id: "dns_1" });
	});
});

describe("provider dialog", () => {
	it("asks Route 53 for its fields, masks the secret and sends the credentials once", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<DnsProvidersPage />,
			{
				"dnsProvider.list": list([]),
				"dnsProvider.create": () => ({ ...provider, usedBy: [], lastTest: null }),
			},
			ALL,
		);
		await user.click(
			(await screen.findAllByRole("button", { name: "Add DNS provider" }))[0] as HTMLElement,
		);
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("combobox"));
		await user.click(await screen.findByRole("option", { name: "Amazon Route 53" }));
		await user.type(within(dialog).getByLabelText(/^Name/), "AWS prod");
		await user.type(within(dialog).getByLabelText(/^Access key ID/), "AKIAIOSFODNN7EXAMPLE");
		const secret = within(dialog).getByLabelText(/^Secret access key/);
		expect(secret.getAttribute("type")).toBe("password");
		await user.type(secret, "wJalrXUtnFEMIAK7MDENGbPxRfiCYEXAMPLEKEY");
		await user.click(within(dialog).getByRole("button", { name: "Add provider" }));
		await waitFor(() => expect(callsTo("dnsProvider.create")).toHaveLength(1));
		expect(callsTo("dnsProvider.create")[0]?.input).toMatchObject({
			kind: "route53",
			name: "AWS prod",
			credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", region: "us-east-1" },
		});
	});

	it("never offers the stored secret back when editing, and keeps it unless replaced", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<DnsProvidersPage />,
			{ "dnsProvider.list": list([provider]), "dnsProvider.update": () => provider },
			ALL,
		);
		await user.click(await screen.findByRole("button", { name: "Edit Prod zones" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByLabelText(/^API token/)).toBeNull();
		await user.clear(within(dialog).getByLabelText(/^Name/));
		await user.type(within(dialog).getByLabelText(/^Name/), "Renamed");
		await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
		await waitFor(() => expect(callsTo("dnsProvider.update")).toHaveLength(1));
		expect(callsTo("dnsProvider.update")[0]?.input).toEqual({ id: "dns_1", name: "Renamed" });
	});
});
