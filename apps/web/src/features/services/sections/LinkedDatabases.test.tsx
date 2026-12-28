import { fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { EditorProvider, IssuesProvider } from "../form-kit";
import { groupIssues } from "../issues";
import { buildSpec, defaultSpecForm, newKv, newRid, type SpecForm } from "../spec-form";
import { LinkedDatabases } from "./LinkedDatabases";

type Item = { name: string; engine: "postgres" | "mysql" | "mongo" | "redis" | null };
let databases: { items: Item[]; isPending: boolean; isError: boolean } = {
	items: [],
	isPending: false,
	isError: false,
};

vi.mock("../use-environment-databases", () => ({
	useEnvironmentDatabases: () => databases,
}));

// The real controls are popovers; a native select keeps the test on behaviour, not on Radix.
vi.mock("@/ui/combobox", () => ({
	Combobox: ({
		options,
		value,
		onValueChange,
	}: {
		options: { value: string; label: string }[];
		value?: string;
		onValueChange?: (v: string) => void;
	}) => (
		<select aria-label="Database" value={value} onChange={(e) => onValueChange?.(e.target.value)}>
			<option value="">none</option>
			{options.map((o) => (
				<option key={o.value} value={o.value}>
					{o.label}
				</option>
			))}
		</select>
	),
}));

vi.mock("@/ui/select", () => ({
	Select: ({
		options,
		value,
		onValueChange,
		id,
	}: {
		options: { value: string; label: string }[];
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

const env = {
	environmentId: "env_1",
	nodes: { options: [], loading: false, error: null, available: true },
	readOnly: false,
	canCreateSecret: true,
	serviceName: "storefront-api",
};

let latest: SpecForm = defaultSpecForm("nod_dev");

function Harness({
	initial,
	children,
}: {
	initial: SpecForm;
	children: (f: SpecForm, set: (f: SpecForm) => void) => ReactNode;
}) {
	const [form, setForm] = useState(initial);
	latest = form;
	const built = buildSpec({ ...form, image: "nginx:1.27" }, "storefront-api");
	return (
		<TooltipProvider>
			<IssuesProvider value={groupIssues(built.ok ? [] : built.issues)}>
				<EditorProvider value={env}>{children(form, setForm)}</EditorProvider>
			</IssuesProvider>
		</TooltipProvider>
	);
}

const show = (initial = defaultSpecForm("nod_dev")) =>
	render(
		<Harness initial={initial}>{(f, set) => <LinkedDatabases form={f} onChange={set} />}</Harness>,
	);

beforeEach(() => {
	latest = defaultSpecForm("nod_dev");
	databases = { items: [], isPending: false, isError: false };
});

describe("LinkedDatabases", () => {
	it("explains that there is nothing to link when the environment has no database", () => {
		show();
		expect(screen.getByText(/No databases in this environment yet/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add link" })).toBeNull();
	});

	it("adds a link to the only database with the variable pre-filled for its engine", () => {
		databases.items = [{ name: "orders", engine: "postgres" }];
		show();
		fireEvent.click(screen.getByRole("button", { name: "Add link" }));
		expect(latest.databaseLinks).toMatchObject([
			{ env: "DATABASE_URL", service: "orders", part: "url" },
		]);
		expect(screen.getByLabelText<HTMLInputElement>("Database link 1 variable name").value).toBe(
			"DATABASE_URL",
		);
	});

	it.each([
		["mongo", "MONGODB_URI"],
		["redis", "REDIS_URL"],
		["mysql", "DATABASE_URL"],
	] as const)("pre-fills %s as %s when a database is picked", (engine, variable) => {
		databases.items = [
			{ name: "first", engine: "postgres" },
			{ name: "second", engine },
		];
		show();
		fireEvent.click(screen.getByRole("button", { name: "Add link" }));
		fireEvent.change(screen.getByLabelText("Database"), { target: { value: "second" } });
		expect(latest.databaseLinks[0]).toMatchObject({ service: "second", env: variable });
	});

	it("keeps a variable name the user typed when another database is picked", () => {
		databases.items = [
			{ name: "first", engine: "postgres" },
			{ name: "cache", engine: "redis" },
		];
		show();
		fireEvent.click(screen.getByRole("button", { name: "Add link" }));
		fireEvent.change(screen.getByLabelText("Database link 1 variable name"), {
			target: { value: "PRIMARY_DB" },
		});
		fireEvent.change(screen.getByLabelText("Database"), { target: { value: "cache" } });
		expect(latest.databaseLinks[0]).toMatchObject({ service: "cache", env: "PRIMARY_DB" });
	});

	it("changes the part, removes the link, and builds a spec that holds names only", () => {
		databases.items = [{ name: "orders", engine: "postgres" }];
		show();
		fireEvent.click(screen.getByRole("button", { name: "Add link" }));
		fireEvent.change(screen.getByLabelText("Database link 1 value"), { target: { value: "host" } });
		const built = buildSpec({ ...latest, image: "nginx:1.27" });
		expect(built.ok && built.spec.databaseLinks).toEqual([
			{ env: "DATABASE_URL", service: "orders", part: "host" },
		]);
		fireEvent.click(screen.getByRole("button", { name: "Remove database link 1" }));
		expect(latest.databaseLinks).toEqual([]);
	});

	it("shows a variable that another binding already uses", () => {
		databases.items = [{ name: "orders", engine: "postgres" }];
		show({
			...defaultSpecForm("nod_dev"),
			env: [newKv("DATABASE_URL", "x")],
			databaseLinks: [{ rid: newRid(), env: "DATABASE_URL", service: "orders", part: "url" }],
		});
		expect(screen.getByText(/already set by a variable or a secret/)).toBeTruthy();
	});

	it("marks a linked database that is no longer in the environment", () => {
		databases.items = [{ name: "orders", engine: "postgres" }];
		show({
			...defaultSpecForm("nod_dev"),
			databaseLinks: [{ rid: newRid(), env: "DATABASE_URL", service: "retired", part: "url" }],
		});
		expect(screen.getByRole("option", { name: "retired" })).toBeTruthy();
	});
});
