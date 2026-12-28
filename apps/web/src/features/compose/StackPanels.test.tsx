import { screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import type { StackDetail, StackDiff } from "./compose-model";
import { StackEnvPanel } from "./StackEnvPanel";
import { StackSourcePanel } from "./StackSourcePanel";
import { MASK, stackAbilities } from "./stack-model";

const YAML = "services:\n  web:\n    image: nginx\n";

const stack: StackDetail = {
	id: "cmp_1",
	environmentId: "env_1",
	name: "Shop",
	slug: "shop",
	namePrefix: "shop",
	nodeId: "nod_1",
	sourceKind: "paste",
	git: null,
	yaml: YAML,
	envText: `APP_URL=https://shop.example.com\nDB_PASSWORD=${MASK}\n`,
	managedSecrets: [],
	createdAt: "2026-03-01T00:00:00.000Z",
	updatedAt: "2026-03-01T00:00:00.000Z",
	services: [],
};

const diff = (over: Partial<StackDiff> = {}): StackDiff =>
	({
		sourceKind: "paste",
		yaml: `${YAML}# edited\n`,
		previousYaml: YAML,
		changes: [{ name: "web", kind: "update", changedKeys: ["image"] }],
		secrets: { create: [], update: [], remove: [] },
		nameConflicts: [],
		ok: true,
		issues: [],
		notes: [],
		envRefs: [],
		services: [{ name: "web", composeName: "web", built: false, dependsOn: [], spec: {} }],
		dependencyOrder: ["web"],
		secretNames: [],
		...over,
	}) as StackDiff;

const redeployResult = {
	changes: [],
	secrets: { create: [], update: [], remove: [] },
	removedFromFile: [],
	pruned: [],
	pruneFailures: [],
	notes: [],
	warnings: [],
	deployments: [],
};

const all = stackAbilities(() => true);
const PERMS = ["service:update", "service:deploy", "service:delete"];

const isDisabled = (el: HTMLElement): boolean => el.hasAttribute("disabled");

describe("StackEnvPanel", () => {
	it("saves the text as it is, keeping masked credentials, without deploying", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<StackEnvPanel stack={stack} abilities={all} onRedeployed={() => undefined} />,
			{ "compose.redeploy": () => redeployResult, "compose.get": () => stack },
			PERMS,
		);
		const box = screen.getByRole("textbox", { name: "Variables" });
		expect((box as HTMLTextAreaElement).value).toBe(stack.envText);
		await user.type(box, "EXTRA=1");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(callsTo("compose.redeploy")).toHaveLength(1));
		expect(callsTo("compose.redeploy")[0]?.input).toEqual({
			id: "cmp_1",
			envText: `${stack.envText}EXTRA=1`,
			prune: false,
			deploy: false,
		});
		expect(callsTo("compose.diff")).toHaveLength(0);
	});

	it("shows an API error next to the field", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<StackEnvPanel stack={stack} abilities={all} onRedeployed={() => undefined} />,
			{
				"compose.redeploy": () => {
					throw new Error("Variable names cannot contain spaces.");
				},
			},
			PERMS,
		);
		await user.type(screen.getByRole("textbox", { name: "Variables" }), "X");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("Variable names cannot contain spaces.")).toBeTruthy();
	});

	it("is read only without permission to update", () => {
		renderWithApi(
			<StackEnvPanel
				stack={stack}
				abilities={stackAbilities(() => false)}
				onRedeployed={() => undefined}
			/>,
			{},
		);
		expect(isDisabled(screen.getByRole("textbox", { name: "Variables" }))).toBe(true);
		expect(isDisabled(screen.getByRole("button", { name: "Save and redeploy" }))).toBe(true);
	});
});

describe("StackSourcePanel", () => {
	async function openEditor(user: UserEvent) {
		await user.click(screen.getByRole("button", { name: "Edit source" }));
		return screen.findByRole("textbox", { name: "Compose file" });
	}

	it("only applies a preview of exactly what is in the editor", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<StackSourcePanel stack={stack} abilities={all} onRedeployed={() => undefined} />,
			{
				"compose.diff": () => diff(),
				"compose.redeploy": () => redeployResult,
				"compose.get": () => stack,
			},
			PERMS,
		);
		const editor = await openEditor(user);
		const apply = screen.getByRole("button", { name: "Apply and deploy" });
		expect(isDisabled(apply)).toBe(true);

		await user.type(editor, "# edited");
		await user.click(screen.getByRole("button", { name: "Preview changes" }));
		expect(await screen.findByText("Changed")).toBeTruthy();
		expect(screen.getByText("image", { selector: "span.num.text-xs" })).toBeTruthy();
		await waitFor(() => expect(isDisabled(apply)).toBe(false));

		await user.type(editor, "!");
		expect(await screen.findByText(/changed the source after the last preview/i)).toBeTruthy();
		expect(isDisabled(apply)).toBe(true);
		expect(callsTo("compose.redeploy")).toHaveLength(0);
	});

	it("blocks applying a file with errors and lists them", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<StackSourcePanel stack={stack} abilities={all} onRedeployed={() => undefined} />,
			{
				"compose.diff": () =>
					diff({
						ok: false,
						issues: [
							{
								service: "web",
								construct: "privileged",
								reason: "Privileged containers are not allowed.",
								severity: "error",
							},
						],
					}),
			},
			PERMS,
		);
		await user.type(await openEditor(user), "# x");
		await user.click(screen.getByRole("button", { name: "Preview changes" }));
		expect(await screen.findByText("Privileged containers are not allowed.")).toBeTruthy();
		expect(screen.getByText(/The file has 1 error/)).toBeTruthy();
		expect(isDisabled(screen.getByRole("button", { name: "Apply and deploy" }))).toBe(true);
	});

	it("keeps removing services off by default and sends the options it was given", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<StackSourcePanel stack={stack} abilities={all} onRedeployed={() => undefined} />,
			{
				"compose.diff": () =>
					diff({ changes: [{ name: "old", kind: "remove" }] as StackDiff["changes"] }),
				"compose.redeploy": () => redeployResult,
				"compose.get": () => stack,
			},
			PERMS,
		);
		await user.type(await openEditor(user), "# x");
		await user.click(screen.getByRole("button", { name: "Preview changes" }));
		const prune = await screen.findByRole("switch", {
			name: "Remove services that are no longer in the file",
		});
		expect(prune.getAttribute("aria-checked")).toBe("false");
		await user.click(prune);
		await user.click(screen.getByRole("switch", { name: "Deploy after applying" }));
		await user.click(screen.getByRole("button", { name: "Apply" }));
		await waitFor(() => expect(callsTo("compose.redeploy")).toHaveLength(1));
		expect(callsTo("compose.redeploy")[0]?.input).toEqual({
			id: "cmp_1",
			source: { yaml: `${YAML}# x` },
			prune: true,
			deploy: false,
		});
	});
});
