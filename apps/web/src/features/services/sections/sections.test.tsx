import { fireEvent, render, screen, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { CodeEditor, lineNumbers } from "../CodeEditor";
import { EditorProvider, IssuesProvider } from "../form-kit";
import { groupIssues } from "../issues";
import { buildSpec, defaultSpecForm, type SpecForm } from "../spec-form";
import { BasicAuthSection } from "./BasicAuthSection";
import { ConfigFilesSection } from "./ConfigFilesSection";
import { SourceSection } from "./SourceSection";

vi.mock("../pickers", () => ({
	GitProviderPicker: () => <div>provider picker</div>,
	RegistryPicker: () => <div>registry picker</div>,
}));

vi.mock("../RepositoryBrowse", () => ({
	BrowseRepositories: () => null,
	BrowseBranches: () => null,
}));

vi.mock("@/ui/copy-button", () => ({
	CopyButton: ({ value }: { value: string }) => <button type="button">Copy {value.length}</button>,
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
	readOnly = false,
}: {
	initial: SpecForm;
	children: (form: SpecForm, set: (f: SpecForm) => void) => ReactNode;
	readOnly?: boolean;
}) {
	const [form, setForm] = useState(initial);
	latest = form;
	const built = buildSpec({ ...form, image: "nginx:1.27" }, "storefront-api");
	const issues = built.ok ? [] : built.issues;
	return (
		<TooltipProvider>
			<IssuesProvider value={groupIssues(issues)}>
				<EditorProvider value={{ ...env, readOnly }}>{children(form, setForm)}</EditorProvider>
			</IssuesProvider>
		</TooltipProvider>
	);
}

beforeEach(() => {
	latest = defaultSpecForm("nod_dev");
});

describe("CodeEditor", () => {
	it("numbers one line per newline, and shows 1 for an empty file", () => {
		expect(lineNumbers("")).toEqual([1]);
		expect(lineNumbers("a")).toEqual([1]);
		expect(lineNumbers("a\nb\n")).toEqual([1, 2, 3]);
	});

	it("reports edits and grows the gutter with the content", () => {
		const onChange = vi.fn();
		const { container, rerender } = render(
			<CodeEditor label="app.conf" value="" onChange={onChange} />,
		);
		const area = screen.getByLabelText("app.conf");
		fireEvent.change(area, { target: { value: "a\nb" } });
		expect(onChange).toHaveBeenCalledWith("a\nb");
		rerender(<CodeEditor label="app.conf" value={"a\nb\nc\nd\ne\nf\ng\nh"} onChange={onChange} />);
		expect(container.querySelectorAll("[aria-hidden] > div")).toHaveLength(8);
	});
});

describe("BasicAuthSection", () => {
	it("adds a user, generates a password once and keeps it out of the spec", () => {
		render(
			<Harness initial={defaultSpecForm("nod_dev")}>
				{(f, set) => <BasicAuthSection form={f} onChange={set} />}
			</Harness>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Add user" }));
		fireEvent.change(screen.getByLabelText("User 1 name"), { target: { value: "ops-readonly" } });
		fireEvent.click(screen.getByRole("button", { name: "Generate password" }));

		const shown = screen.getByLabelText("User 1 password (generated)");
		expect(shown.textContent).toHaveLength(24);
		expect(screen.getByText(/Copy it now/)).toBeTruthy();
		expect(screen.getByText("BASICAUTH_STOREFRONT_API_OPS_READONLY")).toBeTruthy();
		expect(latest.basicAuth[0]?.password).toBe(shown.textContent);

		const built = buildSpec({ ...latest, image: "nginx:1.27" }, "storefront-api");
		expect(built.ok).toBe(true);
		expect(JSON.stringify(built.ok && built.spec)).not.toContain(shown.textContent ?? "never");
	});

	it("lets a stored user keep the password, and rotate it on request", () => {
		const initial = {
			...defaultSpecForm("nod_dev"),
			basicAuth: [
				{ rid: "r1", username: "ops", secretName: "BASICAUTH_WEB_OPS", password: "", stored: true },
			],
		};
		render(
			<Harness initial={initial}>
				{(f, set) => <BasicAuthSection form={f} onChange={set} />}
			</Harness>,
		);
		expect(screen.getByText("BASICAUTH_WEB_OPS")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Rotate" }));
		fireEvent.click(screen.getByRole("button", { name: "Enter my own" }));
		fireEvent.change(screen.getByLabelText("User 1 password"), {
			target: { value: "a-new-password" },
		});
		expect(latest.basicAuth[0]).toMatchObject({ password: "a-new-password", stored: true });
		fireEvent.click(screen.getByRole("button", { name: "Keep the current password" }));
		expect(latest.basicAuth[0]?.password).toBe("");
	});

	it("removing a user drops the reference only", () => {
		const initial = {
			...defaultSpecForm("nod_dev"),
			basicAuth: [{ rid: "r1", username: "ops", secretName: "S1", password: "", stored: true }],
		};
		render(
			<Harness initial={initial}>
				{(f, set) => <BasicAuthSection form={f} onChange={set} />}
			</Harness>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Remove user 1" }));
		expect(latest.basicAuth).toEqual([]);
	});

	it("shows an unset password as an inline error on the user", () => {
		render(
			<Harness initial={defaultSpecForm("nod_dev")}>
				{(f, set) => <BasicAuthSection form={f} onChange={set} />}
			</Harness>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Add user" }));
		fireEvent.change(screen.getByLabelText("User 1 name"), { target: { value: "ops" } });
		expect(screen.getByText("Set a password for this user.")).toBeTruthy();
	});
});

describe("ConfigFilesSection", () => {
	it("adds a mount with a file and reports the size against the limit", () => {
		render(
			<Harness initial={defaultSpecForm("nod_dev")}>
				{(f, set) => <ConfigFilesSection form={f} onChange={set} />}
			</Harness>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Add mount" }));
		fireEvent.change(screen.getByLabelText("Mount 1 path"), { target: { value: "/etc/shop" } });
		fireEvent.change(screen.getByLabelText("Mount 1 file 1 name"), {
			target: { value: "app.conf" },
		});
		fireEvent.change(screen.getByLabelText("Mount 1 file 1 content"), {
			target: { value: "k=v\n" },
		});
		expect(screen.getByText("/etc/shop/app.conf")).toBeTruthy();
		expect(screen.getByRole("meter").getAttribute("aria-valuenow")).toBe("4");
		expect(screen.getByText(/of 256 KiB/)).toBeTruthy();
	});

	it("flags a forbidden mount path and a path-like file name inline", () => {
		render(
			<Harness initial={defaultSpecForm("nod_dev")}>
				{(f, set) => <ConfigFilesSection form={f} onChange={set} />}
			</Harness>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Add mount" }));
		fireEvent.change(screen.getByLabelText("Mount 1 path"), {
			target: { value: "/var/run/docker" },
		});
		fireEvent.change(screen.getByLabelText("Mount 1 file 1 name"), { target: { value: "a/b" } });
		expect(screen.getByText("Mounting files at /var/run/docker is not allowed.")).toBeTruthy();
		expect(screen.getByText(/No slashes/)).toBeTruthy();
	});

	it("keeps a stored secret file hidden until new content is typed", () => {
		const initial = {
			...defaultSpecForm("nod_dev"),
			configMounts: [
				{
					rid: "m1",
					mountPath: "/etc/shop",
					files: [
						{
							rid: "f1",
							name: "token",
							content: "",
							secret: true,
							secretName: "CFGFILE_WEB_TOKEN",
							stored: true,
						},
					],
				},
			],
		};
		render(
			<Harness initial={initial}>
				{(f, set) => <ConfigFilesSection form={f} onChange={set} />}
			</Harness>,
		);
		const area = screen.getByLabelText("Mount 1 file 1 content") as HTMLTextAreaElement;
		expect(area.value).toBe("");
		expect(area.placeholder).toMatch(/Stored as secret CFGFILE_WEB_TOKEN/);
		expect(screen.getByText("CFGFILE_WEB_TOKEN")).toBeTruthy();
		fireEvent.change(area, { target: { value: "new-token" } });
		expect(screen.getByText(/Will be stored as secret/)).toBeTruthy();
		expect(latest.configMounts[0]?.files[0]).toMatchObject({
			content: "new-token",
			stored: true,
			secret: true,
		});
	});

	it("turning the secret switch on makes the file a secret reference", () => {
		render(
			<Harness initial={defaultSpecForm("nod_dev")}>
				{(f, set) => <ConfigFilesSection form={f} onChange={set} />}
			</Harness>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Add mount" }));
		fireEvent.change(screen.getByLabelText("Mount 1 path"), { target: { value: "/etc/shop" } });
		fireEvent.change(screen.getByLabelText("Mount 1 file 1 name"), {
			target: { value: "api.key" },
		});
		fireEvent.change(screen.getByLabelText("Mount 1 file 1 content"), { target: { value: "abc" } });
		fireEvent.click(screen.getByRole("switch", { name: "Mount 1 file 1 is a secret" }));
		const built = buildSpec({ ...latest, image: "nginx:1.27" }, "storefront-api");
		expect(built.ok && built.spec.configMounts[0]?.files).toEqual([
			{ name: "api.key", secret: true, secretName: "CFGFILE_STOREFRONT_API_API_KEY" },
		]);
		expect(screen.getByText("CFGFILE_STOREFRONT_API_API_KEY")).toBeTruthy();
	});

	it("is read-only without service:update", () => {
		const initial = {
			...defaultSpecForm("nod_dev"),
			configMounts: [
				{
					rid: "m1",
					mountPath: "/etc/shop",
					files: [
						{
							rid: "f1",
							name: "a.conf",
							content: "x",
							secret: false,
							secretName: "",
							stored: false,
						},
					],
				},
			],
		};
		render(
			<Harness initial={initial} readOnly>
				{(f, set) => <ConfigFilesSection form={f} onChange={set} />}
			</Harness>,
		);
		expect(screen.queryByRole("button", { name: "Add mount" })).toBeNull();
		const area = screen.getByLabelText("Mount 1 file 1 content") as HTMLTextAreaElement;
		expect(area.disabled).toBe(true);
		expect(within(document.body).queryByRole("button", { name: /Remove/ })).toBeNull();
	});
});

describe("SourceSection", () => {
	const gitForm = (over: Partial<SpecForm> = {}): SpecForm => ({
		...defaultSpecForm("nod_dev"),
		sourceType: "git",
		repoUrl: "https://github.com/acme/web.git",
		...over,
	});

	it("edits the build target and the watch paths and explains the glob rules", () => {
		render(
			<Harness initial={gitForm()}>
				{(f, set) => <SourceSection form={f} onChange={set} />}
			</Harness>,
		);
		fireEvent.change(screen.getByLabelText(/Build target/), { target: { value: "production" } });
		fireEvent.change(screen.getByLabelText(/Watch paths/), {
			target: { value: "src/**\npackage.json" },
		});
		expect(latest.buildTarget).toBe("production");
		expect(latest.watchPaths).toBe("src/**\npackage.json");
		expect(screen.getByText(/Empty means every push deploys/)).toBeTruthy();
		expect(screen.getByText(/without a slash matches at any depth/)).toBeTruthy();
	});

	it("hides the target for other build types and both fields for image sources", () => {
		const { unmount } = render(
			<Harness initial={gitForm({ buildType: "nixpacks" })}>
				{(f, set) => <SourceSection form={f} onChange={set} />}
			</Harness>,
		);
		expect(screen.queryByLabelText(/Build target/)).toBeNull();
		expect(screen.getByLabelText(/Watch paths/)).toBeTruthy();
		unmount();
		render(
			<Harness initial={defaultSpecForm("nod_dev")}>
				{(f, set) => <SourceSection form={f} onChange={set} />}
			</Harness>,
		);
		expect(screen.queryByLabelText(/Watch paths/)).toBeNull();
	});

	it("shows an invalid pattern inline and locks the fields when read-only", () => {
		render(
			<Harness initial={gitForm({ watchPaths: "../etc" })} readOnly>
				{(f, set) => <SourceSection form={f} onChange={set} />}
			</Harness>,
		);
		expect(screen.getByText(/must not contain/)).toBeTruthy();
		expect((screen.getByLabelText(/Watch paths/) as HTMLTextAreaElement).disabled).toBe(true);
		expect((screen.getByLabelText(/Build target/) as HTMLInputElement).disabled).toBe(true);
	});
});
