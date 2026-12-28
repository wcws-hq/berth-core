import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { EditorProvider, IssuesProvider } from "../form-kit";
import { defaultSpecForm, type SpecForm } from "../spec-form";

const api = vi.hoisted(() => ({
	networksAllowed: false,
	check: vi.fn(),
}));

vi.mock("../use-publish-policy", () => ({
	usePublishPolicy: () => ({
		allowPublishedPorts: false,
		allowPublishOnAllInterfaces: false,
		allowPrivilegedHostPorts: false,
		allowExtraNetworks: api.networksAllowed,
	}),
}));

vi.mock("@/lib/trpc", () => ({
	apiError: (e: unknown) => ({ message: e instanceof Error ? e.message : "failed" }),
	useTRPC: () => ({
		service: {
			checkDomain: { mutationOptions: () => ({ mutationFn: api.check }) },
			fixDomainDns: { mutationOptions: () => ({ mutationFn: vi.fn() }) },
		},
	}),
}));

// The real control is a popover; a native select keeps the test on behaviour, not on Radix.
vi.mock("@/ui/select", () => ({
	Select: ({
		options,
		value,
		onValueChange,
		id,
	}: {
		options: readonly { value: string; label: string }[];
		value?: string;
		onValueChange?: (v: string) => void;
		id?: string;
	}) => (
		<select id={id} value={value} onChange={(e) => onValueChange?.(e.target.value)}>
			{options.map((o) => (
				<option key={o.value} value={o.value}>
					{o.label}
				</option>
			))}
		</select>
	),
}));

import { AdvancedSection } from "./AdvancedSection";
import { ValidateDns } from "./ValidateDns";

const env = {
	environmentId: "env_1",
	nodes: { options: [], loading: false, error: null, available: true },
	readOnly: false,
	canCreateSecret: true,
	serviceName: "web",
	serviceId: "svc_1",
};

let latest: SpecForm = defaultSpecForm("nod_1");

function Harness({
	children,
	editor = env,
}: {
	children: (f: SpecForm, set: (f: SpecForm) => void) => ReactNode;
	editor?: typeof env | Omit<typeof env, "serviceId">;
}) {
	const [form, setForm] = useState(defaultSpecForm("nod_1"));
	latest = form;
	return (
		<QueryClientProvider client={new QueryClient()}>
			<TooltipProvider>
				<IssuesProvider value={{}}>
					<EditorProvider value={editor}>{children(form, setForm)}</EditorProvider>
				</IssuesProvider>
			</TooltipProvider>
		</QueryClientProvider>
	);
}

beforeEach(() => {
	api.networksAllowed = false;
	api.check.mockReset();
	latest = defaultSpecForm("nod_1");
});

describe("AdvancedSection", () => {
	const show = () =>
		render(<Harness>{(f, set) => <AdvancedSection form={f} onChange={set} />}</Harness>);

	it("holds the start command, identity, restart policy, limits and networks", () => {
		show();
		expect(screen.getByLabelText("Command")).toBeTruthy();
		expect(screen.getByLabelText("Arguments")).toBeTruthy();
		expect(screen.getByLabelText("Working directory")).toBeTruthy();
		expect(screen.getByLabelText("User")).toBeTruthy();
		expect(screen.getByLabelText("Hostname")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add limit" })).toBeTruthy();
	});

	it("edits the start command and identity", () => {
		show();
		fireEvent.change(screen.getByLabelText("Command"), { target: { value: "node" } });
		fireEvent.change(screen.getByLabelText("User"), { target: { value: "1000:1000" } });
		fireEvent.change(screen.getByLabelText("Hostname"), { target: { value: "app-1" } });
		expect(latest).toMatchObject({ command: "node", user: "1000:1000", hostname: "app-1" });
	});

	it("changes the restart policy", () => {
		show();
		fireEvent.change(screen.getByDisplayValue("Unless stopped (default)"), {
			target: { value: "always" },
		});
		expect(latest.restartPolicy).toBe("always");
	});

	it("adds, edits and removes a process limit", () => {
		show();
		fireEvent.click(screen.getByRole("button", { name: "Add limit" }));
		expect(latest.ulimits).toMatchObject([{ name: "nofile", soft: "1024", hard: "65536" }]);
		fireEvent.change(screen.getByLabelText("Limit 1 soft"), { target: { value: "2048" } });
		expect(latest.ulimits[0]?.soft).toBe("2048");
		fireEvent.click(screen.getByRole("button", { name: "Remove limit 1" }));
		expect(latest.ulimits).toEqual([]);
	});

	it("explains that extra networks are off and offers no way to add one", () => {
		show();
		expect(screen.getByText(/Joining extra networks is off/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add network" })).toBeNull();
	});

	it("lets an allowed organization add and remove a network", () => {
		api.networksAllowed = true;
		show();
		fireEvent.click(screen.getByRole("button", { name: "Add network" }));
		fireEvent.change(screen.getByLabelText("Network 1 name"), { target: { value: "shared-db" } });
		expect(latest.extraNetworks).toMatchObject([{ name: "shared-db" }]);
		fireEvent.click(screen.getByRole("button", { name: "Remove network 1" }));
		expect(latest.extraNetworks).toEqual([]);
	});

	it("edits the release command and its time limit, and says when it runs", () => {
		show();
		expect(screen.getByText(/before the new version gets traffic/)).toBeTruthy();
		expect(screen.getByText(/the current version keeps serving/)).toBeTruthy();
		fireEvent.change(screen.getByLabelText("Release command"), {
			target: { value: "npx prisma db push" },
		});
		fireEvent.change(screen.getByLabelText("Time limit (seconds)"), { target: { value: "600" } });
		expect(latest).toMatchObject({
			releaseCommand: "npx prisma db push",
			releaseTimeoutSec: "600",
		});
	});

	it("shows a stored release command as a quoted string", () => {
		const stored = {
			...defaultSpecForm("nod_1"),
			releaseCommand: "sh -c 'npx prisma migrate deploy && node seed.js'",
		};
		render(<Harness>{(_f, set) => <AdvancedSection form={stored} onChange={set} />}</Harness>);
		expect((screen.getByLabelText("Release command") as HTMLInputElement).value).toBe(
			"sh -c 'npx prisma migrate deploy && node seed.js'",
		);
	});
});

describe("ValidateDns", () => {
	const show = (
		editor: typeof env | Omit<typeof env, "serviceId"> = env,
		host = "shop.example.com",
	) => render(<Harness editor={editor}>{() => <ValidateDns host={host} index={0} />}</Harness>);

	it("is not offered while the service is being created", () => {
		const { serviceId: _s, ...creating } = env;
		show(creating);
		expect(screen.queryByRole("button", { name: /Validate DNS/ })).toBeNull();
	});

	it("is disabled until a host is typed", () => {
		show(env, "  ");
		expect(screen.getByRole("button", { name: /Validate DNS/ }).hasAttribute("disabled")).toBe(
			true,
		);
	});

	it("checks the host on click and shows a badge with the note", async () => {
		api.check.mockResolvedValue({
			status: "wrong-address",
			records: ["8.8.4.4"],
			expected: "93.184.216.34",
			note: "shop.example.com does not point to this server.",
		});
		show();
		fireEvent.click(screen.getByRole("button", { name: /Validate DNS/ }));
		await waitFor(() => expect(screen.getByText("Wrong address")).toBeTruthy());
		expect(api.check).toHaveBeenCalledWith(
			{ id: "svc_1", host: "shop.example.com" },
			expect.anything(),
		);
		expect(screen.getByText(/does not point to this server/)).toBeTruthy();
	});

	it("shows the cannot compare badge when the server address is unknown", async () => {
		api.check.mockResolvedValue({
			status: "unknown-address",
			records: ["93.184.216.34"],
			expected: null,
			note: "This server's public address is unknown.",
		});
		show();
		fireEvent.click(screen.getByRole("button", { name: /Validate DNS/ }));
		await waitFor(() => expect(screen.getByText("Cannot compare")).toBeTruthy());
	});

	it("shows the API error instead of a result", async () => {
		api.check.mockRejectedValue(new Error("Internal names cannot be checked"));
		show();
		fireEvent.click(screen.getByRole("button", { name: /Validate DNS/ }));
		await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Internal names/));
	});
});
