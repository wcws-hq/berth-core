import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { CertificatesPage } from "./CertificatesPage";
import { testKeyPem } from "./test-key-pem";

const cert = {
	id: "crt_1",
	name: "Demo wildcard",
	commonName: "demo.example.com",
	subjects: ["demo.example.com", "*.demo.example.com"],
	issuer: "Demo CA",
	serialNumber: "01",
	fingerprint: "AA:BB",
	keyType: "ec" as const,
	keyBits: 256,
	chainLength: 1,
	notBefore: "2030-01-01T00:00:00.000Z",
	notAfter: "2030-02-01T00:00:00.000Z",
	status: "expiring" as const,
	daysLeft: 12,
	usedBy: [{ id: "svc_1", name: "api" }],
	createdAt: "2030-01-02T00:00:00.000Z",
};

const list = (items: unknown[]) => () => ({ items, nextCursor: null });
const READ = ["certificate:read"] as const;
const ALL = [...READ, "certificate:create", "certificate:delete", "certificate:reveal"] as const;

describe("CertificatesPage", () => {
	it("shows the list with names, status and usage, and no actions for a viewer", async () => {
		renderWithApi(<CertificatesPage />, { "certificate.list": list([cert]) }, READ);
		expect(await screen.findByText("Demo wildcard")).toBeTruthy();
		expect(screen.getByText("*.demo.example.com")).toBeTruthy();
		expect(screen.getByText("Expiring")).toBeTruthy();
		expect(screen.getByText("12 days left")).toBeTruthy();
		expect(screen.getByText("api")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Upload certificate/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /Reveal private key/ })).toBeNull();
	});

	it("shows a designed empty state with the upload action", async () => {
		renderWithApi(<CertificatesPage />, { "certificate.list": list([]) }, ALL);
		expect(await screen.findByText("No certificates yet")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Upload certificate" }).length).toBeGreaterThan(0);
	});

	it("shows an error state when the list fails", async () => {
		renderWithApi(
			<CertificatesPage />,
			{
				"certificate.list": () => {
					throw new Error("boom");
				},
			},
			READ,
		);
		expect(await screen.findByText("Could not load certificates")).toBeTruthy();
	});

	it("keeps the delete dialog open with the API's in-use message", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<CertificatesPage />,
			{
				"certificate.list": list([cert]),
				"certificate.delete": () => {
					throw new Error("Certificate is used by api (production)");
				},
			},
			ALL,
		);
		await user.click(await screen.findByRole("button", { name: "Delete Demo wildcard" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/still used by api/)).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Delete certificate" }));
		expect(await within(dialog).findByText("Certificate is used by api (production)")).toBeTruthy();
		expect(callsTo("certificate.delete")[0]?.input).toEqual({ id: "crt_1" });
	});

	it("reveals the key only after the click and says it is audited", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<CertificatesPage />,
			{
				"certificate.list": list([cert]),
				"certificate.revealKey": () => ({
					id: "crt_1",
					name: "Demo wildcard",
					privateKeyPem: testKeyPem("PRIVATE KEY", "SECRET"),
				}),
			},
			ALL,
		);
		await user.click(await screen.findByRole("button", { name: /Reveal private key of Demo/ }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/recorded in the audit log/)).toBeTruthy();
		expect(callsTo("certificate.revealKey")).toHaveLength(0);
		await user.click(within(dialog).getByRole("button", { name: "Reveal private key" }));
		expect(await within(dialog).findByText(/SECRET/)).toBeTruthy();
		expect(callsTo("certificate.revealKey")).toHaveLength(1);
		await user.click(within(dialog).getByRole("button", { name: "Hide key" }));
		await waitFor(() => expect(within(dialog).queryByText(/SECRET/)).toBeNull());
	});
});

describe("upload dialog", () => {
	async function openUpload(handlers: Record<string, (input: unknown) => unknown>) {
		const user = userEvent.setup();
		const api = renderWithApi(
			<CertificatesPage />,
			{ "certificate.list": list([]), ...handlers },
			ALL,
		);
		await user.click(
			(await screen.findAllByRole("button", { name: "Upload certificate" }))[0] as HTMLElement,
		);
		return { user, ...api, dialog: await screen.findByRole("dialog") };
	}

	it("blocks an empty submit with sanity errors and sends nothing", async () => {
		const { user, dialog, callsTo } = await openUpload({});
		await user.click(within(dialog).getByRole("button", { name: "Upload certificate" }));
		expect(await within(dialog).findByText("Give the certificate a name.")).toBeTruthy();
		expect(within(dialog).getByText("Paste or load the certificate chain.")).toBeTruthy();
		expect(callsTo("certificate.create")).toHaveLength(0);
	});

	it("shows the API's BAD_REQUEST message inline", async () => {
		const { user, dialog } = await openUpload({
			"certificate.create": () => {
				throw new Error("The private key does not match the certificate.");
			},
		});
		await user.type(within(dialog).getByLabelText(/^Name/), "demo");
		await user.click(within(dialog).getByLabelText(/^Certificate chain/));
		await user.paste("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----");
		await user.click(within(dialog).getByLabelText(/^Private key/));
		await user.paste(testKeyPem("PRIVATE KEY"));
		await user.click(within(dialog).getByRole("button", { name: "Upload certificate" }));
		expect(
			await within(dialog).findByText("The private key does not match the certificate."),
		).toBeTruthy();
	});

	it("shows the parsed metadata after a successful upload", async () => {
		const { user, dialog, callsTo } = await openUpload({ "certificate.create": () => cert });
		await user.type(within(dialog).getByLabelText(/^Name/), "demo");
		await user.click(within(dialog).getByLabelText(/^Certificate chain/));
		await user.paste("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----");
		await user.click(within(dialog).getByLabelText(/^Private key/));
		await user.paste(testKeyPem("PRIVATE KEY"));
		await user.click(within(dialog).getByRole("button", { name: "Upload certificate" }));
		expect(await screen.findByText("Certificate uploaded")).toBeTruthy();
		expect(screen.getByText("Demo CA")).toBeTruthy();
		expect(screen.getByText("EC 256")).toBeTruthy();
		expect(callsTo("certificate.create")[0]?.input).toEqual({
			name: "demo",
			certificatePem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----",
			privateKeyPem: testKeyPem("PRIVATE KEY"),
		});
	});
});
