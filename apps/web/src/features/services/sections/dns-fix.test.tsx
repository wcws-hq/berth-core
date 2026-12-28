import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import type { DnsFixResult, DomainDnsFix } from "@wcws/shared";
import { type ReactNode, useRef, useState } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { EditorProvider, IssuesProvider } from "../form-kit";
import { defaultSpecForm, newRid, type SpecForm } from "../spec-form";

const api = vi.hoisted(() => ({ check: vi.fn(), fix: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	apiError: (e: unknown) => ({ message: e instanceof Error ? e.message : "failed" }),
	useTRPC: () => ({
		service: {
			checkDomain: { mutationOptions: () => ({ mutationFn: api.check }) },
			fixDomainDns: { mutationOptions: () => ({ mutationFn: api.fix }) },
		},
	}),
}));

vi.mock("../pickers", () => ({
	CertificatePicker: () => <div>certificate picker</div>,
	DnsProviderPicker: () => <div>dns provider picker</div>,
}));

// The real control is a popover; a native select keeps the test on behaviour, not on Radix.
vi.mock("@/ui/select", () => ({
	Select: ({
		options,
		value,
		onValueChange,
	}: {
		options: readonly { value: string; label: string }[];
		value?: string;
		onValueChange?: (v: string) => void;
	}) => (
		<select
			aria-label={options.some((o) => o.value === "to-root") ? "www redirect" : "select"}
			value={value}
			onChange={(e) => onValueChange?.(e.target.value)}
		>
			{options.map((o) => (
				<option key={o.value} value={o.value}>
					{o.label}
				</option>
			))}
		</select>
	),
}));

import { DomainsSection } from "./ListSections";
import { RedirectsSection } from "./RedirectsSection";
import { ValidateDns } from "./ValidateDns";

const env = {
	environmentId: "env_1",
	nodes: { options: [], loading: false, error: null, available: true },
	readOnly: false,
	canCreateSecret: true,
	serviceName: "web",
	serviceId: "svc_1",
};

const fixOf = (over: Partial<DomainDnsFix>): DomainDnsFix => ({
	state: "ready",
	providerName: "Cloudflare production",
	current: null,
	expected: "93.184.216.34",
	action: "create",
	summary: "Create A record shop.example.com to 93.184.216.34, proxied",
	message: null,
	...over,
});

const checked = (fix: DomainDnsFix | null) => ({
	status: "unresolved",
	records: [],
	expected: "93.184.216.34",
	note: "shop.example.com does not resolve yet.",
	fix,
});

let latest: SpecForm = defaultSpecForm("nod_1");

function Harness({
	initial = defaultSpecForm("nod_1"),
	editor = env,
	notes,
	children,
}: {
	initial?: SpecForm;
	editor?: typeof env;
	notes?: readonly DnsFixResult[];
	children: (f: SpecForm, set: (f: SpecForm) => void) => ReactNode;
}) {
	const [form, setForm] = useState(initial);
	const wwwTouched = useRef(false);
	latest = form;
	return (
		<QueryClientProvider client={new QueryClient()}>
			<MemoryRouter>
				<TooltipProvider>
					<IssuesProvider value={{}}>
						<EditorProvider
							value={{ ...editor, wwwTouched, ...(notes ? { dnsNotes: notes } : {}) }}
						>
							{children(form, setForm)}
						</EditorProvider>
					</IssuesProvider>
				</TooltipProvider>
			</MemoryRouter>
		</QueryClientProvider>
	);
}

beforeEach(() => {
	api.check.mockReset();
	api.fix.mockReset();
	latest = defaultSpecForm("nod_1");
});

describe("the DNS fix next to the check", () => {
	const show = (host = "shop.example.com", wwwRedirect: SpecForm["wwwRedirect"] = "none") =>
		render(
			<Harness>{() => <ValidateDns host={host} index={0} wwwRedirect={wwwRedirect} />}</Harness>,
		);
	const validate = (name = /Validate DNS/) => fireEvent.click(screen.getByRole("button", { name }));

	it("offers the exact change and runs it, then checks again", async () => {
		api.check.mockResolvedValueOnce(checked(fixOf({}))).mockResolvedValueOnce({
			...checked(fixOf({ state: "in_sync", current: { content: "93.184.216.34", proxied: true } })),
			status: "proxied",
		});
		api.fix.mockResolvedValue({
			results: [
				{
					host: "shop.example.com",
					outcome: "created",
					providerName: "Cloudflare production",
					before: null,
					after: { content: "93.184.216.34", proxied: true },
					message: "Created the A record.",
				},
			],
		});
		show();
		validate();
		const button = await screen.findByRole("button", {
			name: "Fix DNS with Cloudflare production",
		});
		expect(
			screen.getByText("Create A record shop.example.com to 93.184.216.34, proxied"),
		).toBeTruthy();
		expect(api.fix).not.toHaveBeenCalled();

		fireEvent.click(button);
		await waitFor(() =>
			expect(api.fix).toHaveBeenCalledWith(
				{ id: "svc_1", host: "shop.example.com" },
				expect.anything(),
			),
		);
		expect(await screen.findByText("shop.example.com: Created the A record.")).toBeTruthy();
		await waitFor(() => expect(api.check).toHaveBeenCalledTimes(2));
		expect(await screen.findByText("Behind Cloudflare")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Fix DNS/ })).toBeNull();
		expect(
			screen.getByText(
				"Berth sees the record at Cloudflare production: points to 93.184.216.34, proxied",
			),
		).toBeTruthy();
	});

	it("shows why a fix failed, such as a missing permission", async () => {
		api.check.mockResolvedValue(checked(fixOf({})));
		api.fix.mockRejectedValue(new Error("You need the dnsProvider:read permission."));
		show();
		validate();
		fireEvent.click(await screen.findByRole("button", { name: /Fix DNS with/ }));
		expect((await screen.findByRole("alert")).textContent).toMatch(/dnsProvider:read/);
		expect(api.check).toHaveBeenCalledTimes(1);
	});

	it("points to the DNS providers page when no token can see the zone", async () => {
		api.check.mockResolvedValue(
			checked(
				fixOf({
					state: "no_provider",
					providerName: null,
					expected: null,
					summary: null,
					action: null,
					message: "No DNS provider can see example.com.",
				}),
			),
		);
		show();
		validate();
		expect(await screen.findByText("No DNS provider can see example.com.")).toBeTruthy();
		expect(
			screen.getByText(
				"Add a Cloudflare token in Settings, DNS providers and Berth can set this record for you.",
			),
		).toBeTruthy();
		expect(screen.getByRole("link", { name: "Open DNS providers" }).getAttribute("href")).toBe(
			"/settings/dns-providers",
		);
		expect(screen.queryByRole("button", { name: /Fix DNS/ })).toBeNull();
	});

	it("shows a conflict as plain text with no button", async () => {
		api.check.mockResolvedValue(
			checked(
				fixOf({
					state: "conflict",
					summary: null,
					action: null,
					message: "A CNAME record exists on shop.example.com. Berth leaves it alone.",
				}),
			),
		);
		show();
		validate();
		expect(await screen.findByText(/A CNAME record exists/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Fix DNS/ })).toBeNull();
	});

	it("says nothing extra when the user cannot read DNS providers", async () => {
		api.check.mockResolvedValue(checked(null));
		const { container } = show();
		validate();
		await screen.findByText("shop.example.com does not resolve yet.");
		expect(screen.queryByRole("button", { name: /Fix DNS/ })).toBeNull();
		expect(container.textContent).not.toMatch(/Berth sees|Cloudflare token/);
	});

	it("checks the www counterpart too, only while the www redirect is on", async () => {
		api.check.mockResolvedValue(checked(null));
		const { unmount } = show("example.com", "none");
		expect(screen.getAllByRole("button", { name: /Validate DNS/ })).toHaveLength(1);
		unmount();

		show("example.com", "to-root");
		expect(screen.getAllByRole("button", { name: /Validate DNS/ })).toHaveLength(2);
		expect(screen.getByText("www.example.com")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /www\.example\.com/ }));
		await waitFor(() =>
			expect(api.check).toHaveBeenCalledWith(
				{ id: "svc_1", host: "www.example.com" },
				expect.anything(),
			),
		);
	});

	it("checks the bare name of a www host, and nothing for an IP or a wildcard", () => {
		const { unmount } = show("www.example.com", "to-www");
		expect(screen.getByText("example.com")).toBeTruthy();
		unmount();
		show("1.2.3.4", "to-root");
		expect(screen.getAllByRole("button", { name: /Validate DNS/ })).toHaveLength(1);
	});
});

describe("DomainsSection", () => {
	const domain = (host: string) => ({
		rid: newRid(),
		host,
		port: "8080",
		path: "/",
		https: true,
		certificateId: "",
		dnsProviderId: "",
	});
	const withHosts = (hosts: string[], wwwRedirect: SpecForm["wwwRedirect"] = "none"): SpecForm => ({
		...defaultSpecForm("nod_1"),
		domains: hosts.map(domain),
		wwwRedirect,
	});
	const page = (initial: SpecForm, notes?: readonly DnsFixResult[]) =>
		render(
			<Harness initial={initial} {...(notes ? { notes } : {})}>
				{(f, set) => (
					<>
						<DomainsSection form={f} onChange={set} />
						<RedirectsSection form={f} onChange={set} />
					</>
				)}
			</Harness>,
		);
	const typeHost = async (user: UserEvent, host: string) => {
		const input = screen.getByLabelText("Domain 1 hostname");
		await user.click(input);
		await user.clear(input);
		await user.type(input, host);
		await user.tab();
	};

	it("explains the DNS provider picker in plain words", () => {
		page(withHosts(["shop.example.com"]));
		expect(
			screen.getByText(
				"Leave this on None for a normal domain, including one behind the Cloudflare proxy. A provider here is only for wildcard certificates, or when the server cannot open port 80. To let Berth set your DNS records, add the token under Settings, DNS providers; it is used automatically.",
			),
		).toBeTruthy();
		expect(screen.getByText("dns provider picker")).toBeTruthy();
	});

	it("turns the www redirect on when a bare domain is typed and it is off", async () => {
		const user = userEvent.setup();
		page(withHosts([""]));
		await typeHost(user, "example.com");
		expect(latest.wwwRedirect).toBe("to-root");
		expect(
			screen.getByText(
				"www.example.com also reaches this service: it redirects to example.com. It needs its own DNS record, and Berth can set it.",
			),
		).toBeTruthy();
	});

	it("does nothing for a subdomain, and keeps a redirect that is already on", async () => {
		const user = userEvent.setup();
		const { unmount } = page(withHosts([""]));
		await typeHost(user, "shop.example.com");
		expect(latest.wwwRedirect).toBe("none");
		unmount();

		page(withHosts([""], "to-www"));
		await typeHost(user, "example.com");
		expect(latest.wwwRedirect).toBe("to-www");
	});

	it("does not act when a host is focused and left unchanged", async () => {
		const user = userEvent.setup();
		page(withHosts(["example.com"]));
		await user.click(screen.getByLabelText("Domain 1 hostname"));
		await user.tab();
		expect(latest.wwwRedirect).toBe("none");
	});

	it("never overrides a choice the user made by hand", async () => {
		const user = userEvent.setup();
		page(withHosts([""]));
		fireEvent.change(screen.getByLabelText("www redirect"), { target: { value: "to-www" } });
		fireEvent.change(screen.getByLabelText("www redirect"), { target: { value: "none" } });
		await typeHost(user, "example.com");
		expect(latest.wwwRedirect).toBe("none");
	});

	it("shows what Berth did about a domain's record after saving", () => {
		page(withHosts(["example.com", "shop.example.com"]), [
			{
				host: "example.com",
				outcome: "created",
				providerName: "Cloudflare production",
				before: null,
				after: { content: "93.184.216.34", proxied: true },
				message: "Created the A record.",
			},
			{
				host: "shop.example.com",
				outcome: "failed",
				providerName: "Cloudflare production",
				before: null,
				after: null,
				message: "Cloudflare refused the request.",
			},
		]);
		expect(screen.getByText("Berth created the DNS record for example.com.")).toBeTruthy();
		const failed = screen.getByText("Cloudflare refused the request. The domain was saved anyway.");
		expect(failed.className).toMatch(/text-warn/);
	});
});
