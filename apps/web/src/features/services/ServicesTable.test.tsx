import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ServicesTable } from "./ServicesTable";
import { databaseVersion, groupServices, type ServiceItem, shortSource } from "./service-groups";

const nodes = {
	options: [
		{
			id: "nod_1",
			name: "mac-docker",
			runtime: "docker" as const,
			status: "online" as const,
			hostname: null,
		},
	],
	loading: false,
	error: null,
	available: true,
};

const base = {
	environmentId: "env_1",
	environmentName: "production",
	environmentSlug: "production",
	projectId: "prj_1",
	projectName: "Shop",
	projectSlug: "shop",
	nodeId: "nod_1",
	desiredState: "running",
	lastDeployment: "succeeded",
	replicas: 1,
	exposure: "public",
	engine: null,
	createdAt: "2026-03-01T00:00:00.000Z",
	updatedAt: new Date().toISOString(),
};

const app = (over: Record<string, unknown> = {}) => ({
	...base,
	id: "svc_app",
	name: "storefront",
	kind: "app",
	source: { type: "git", repoUrl: "https://github.com/acme/storefront.git", ref: "main" },
	domains: ["shop.example.com"],
	...over,
});

const database = (over: Record<string, unknown> = {}) => ({
	...base,
	id: "svc_db",
	name: "main-db",
	kind: "database",
	engine: "mysql",
	exposure: "internal",
	source: { type: "image", image: "mysql:8.4.13" },
	domains: [],
	...over,
});

function setWidth(wide: boolean) {
	window.matchMedia = ((query: string) => ({
		matches: wide,
		media: query,
		onchange: null,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		dispatchEvent: () => false,
	})) as typeof window.matchMedia;
}

function open(items: unknown[], canCreate = true) {
	return renderWithApi(
		<ServicesTable
			projectId="prj_1"
			environmentId="env_1"
			environmentName="production"
			nodes={nodes}
			canCreate={canCreate}
		/>,
		{ "service.list": () => ({ items, nextCursor: null }) },
		["service:create", "template:deploy"],
	);
}

beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => setWidth(false));

describe("service grouping helpers", () => {
	it("splits apps from databases and sorts each by name", () => {
		const groups = groupServices([
			database({ name: "zeta-db" }),
			app({ name: "b" }),
			app({ name: "a", id: "x" }),
		] as unknown as ServiceItem[]);
		expect(groups.apps.map((s) => s.name)).toEqual(["a", "b"]);
		expect(groups.databases.map((s) => s.name)).toEqual(["zeta-db"]);
	});

	it("shortens sources and reads a database version from its image tag", () => {
		expect(
			shortSource({ type: "git", repoUrl: "https://github.com/acme/shop.git", ref: "dev" }),
		).toBe("acme/shop@dev");
		expect(shortSource({ type: "image", image: "ghcr.io/acme/web:2" })).toBe("ghcr.io/acme/web:2");
		expect(databaseVersion({ type: "image", image: "mysql:8.4.13" })).toBe("8.4.13");
		expect(databaseVersion({ type: "image", image: "redis" })).toBeNull();
	});
});

describe("ServicesTable on a wide screen", () => {
	it("groups apps and databases with counts and their own New actions", async () => {
		setWidth(true);
		open([app(), database()]);
		const apps = await screen.findByRole("heading", { name: /^Apps/ });
		expect(apps.textContent).toContain("1");
		expect(screen.getByRole("heading", { name: /^Databases/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: /New app/ })).toBeTruthy();
		expect(screen.getByRole("link", { name: /New database/ }).getAttribute("href")).toBe(
			"/new/database?project=prj_1&env=env_1",
		);
	});

	it("is a real table with column headers per group, and no Replicas column", async () => {
		setWidth(true);
		open([app(), database()]);
		const table = await screen.findByRole("table", { name: "Apps in production" });
		const heads = within(table)
			.getAllByRole("columnheader")
			.map((h) => h.textContent);
		expect(heads).toEqual(["Name", "Status", "Address", "Server", "Actions"]);
		expect(within(table).getAllByRole("columnheader")[0]?.getAttribute("scope")).toBe("col");
		expect(screen.getByRole("table", { name: "Databases in production" })).toBeTruthy();
	});

	it("shows the repository and branch under an app, and engine plus version under a database", async () => {
		setWidth(true);
		open([app(), database()]);
		expect(await screen.findByText("acme/storefront@main")).toBeTruthy();
		expect(screen.getByText("MySQL 8.4.13")).toBeTruthy();
	});

	it("opens a database on the Databases page and an app on its own page", async () => {
		setWidth(true);
		open([app(), database()]);
		const db = await screen.findByRole("link", { name: "main-db" });
		expect(db.getAttribute("href")).toBe("/databases/svc_db");
		expect(screen.getByRole("link", { name: "storefront" }).getAttribute("href")).toBe(
			"/projects/prj_1/services/svc_app",
		);
	});

	it("says a database is private in plain words instead of 'internal'", async () => {
		setWidth(true);
		open([database()]);
		expect(await screen.findByText("Private, only apps in this project")).toBeTruthy();
		expect(screen.queryByText("internal")).toBeNull();
	});

	it("marks only a row with an available image update", async () => {
		setWidth(true);
		const update = (state: string) => ({
			state,
			image: "mysql:8.4.13",
			tag: "pinned",
			checkedAt: null,
			message: null,
			releaseNotesUrl: null,
		});
		open([
			app({ id: "a1", name: "has-update", imageUpdate: update("available") }),
			app({ id: "a2", name: "is-current", imageUpdate: update("current") }),
			app({ id: "a3", name: "unchecked", imageUpdate: update("unchecked") }),
			app({ id: "a4", name: "agent-old", imageUpdate: update("too_old") }),
			app({ id: "a5", name: "check-failed", imageUpdate: update("failed") }),
			app({ id: "a6", name: "from-git", imageUpdate: null }),
			database({ imageUpdate: update("available") }),
		]);
		const table = await screen.findByRole("table", { name: "Apps in production" });
		const row = (name: string) =>
			within(table).getByRole("link", { name }).closest("tr") as HTMLElement;
		expect(within(row("has-update")).getByText("Update available")).toBeTruthy();
		for (const name of ["is-current", "unchecked", "agent-old", "check-failed", "from-git"]) {
			expect(within(row(name)).queryByText("Update available")).toBeNull();
		}
		const dbTable = screen.getByRole("table", { name: "Databases in production" });
		expect(within(dbTable).getByText("Update available")).toBeTruthy();
	});

	it("marks only a current scan with a fixable critical or high issue", async () => {
		setWidth(true);
		const none = { critical: 0, high: 0, medium: 0, low: 0 };
		const scan = (over: Record<string, unknown>) => ({
			state: "found",
			image: "nginx:1.27",
			scannedAt: "2026-11-16T10:00:00.000Z",
			dbUpdatedAt: null,
			counts: { critical: 1, high: 1, medium: 1, low: 1 },
			fixable: { ...none, high: 1 },
			stale: false,
			message: null,
			...over,
		});
		open([
			app({ id: "s1", name: "fixable", imageScan: scan({}) }),
			app({ id: "s2", name: "stale-scan", imageScan: scan({ stale: true }) }),
			app({ id: "s3", name: "no-fix", imageScan: scan({ fixable: none }) }),
			app({
				id: "s4",
				name: "only-medium-fix",
				imageScan: scan({ fixable: { ...none, medium: 3 } }),
			}),
			app({
				id: "s5",
				name: "clean-one",
				imageScan: scan({ state: "clean", counts: none, fixable: none }),
			}),
			database({ imageScan: scan({ fixable: { ...none, critical: 1 } }) }),
		]);
		const table = await screen.findByRole("table", { name: "Apps in production" });
		const row = (name: string) =>
			within(table).getByRole("link", { name }).closest("tr") as HTMLElement;
		expect(within(row("fixable")).getByText("Fix available")).toBeTruthy();
		for (const name of ["stale-scan", "no-fix", "only-medium-fix", "clean-one"]) {
			expect(within(row(name)).queryByText("Fix available")).toBeNull();
		}
		const dbTable = screen.getByRole("table", { name: "Databases in production" });
		expect(within(dbTable).getByText("Fix available")).toBeTruthy();
	});

	it("keeps long names on one line with the full name in the title", async () => {
		setWidth(true);
		const long = "sohaib-website-with-a-very-long-name-that-would-have-wrapped";
		open([app({ name: long })]);
		const link = await screen.findByRole("link", { name: long });
		expect(link.getAttribute("title")).toBe(long);
		expect(link.className).toContain("truncate");
	});

	it("shows the first address as a link that opens a new tab, and lists the rest behind +N", async () => {
		setWidth(true);
		const user = userEvent.setup();
		open([app({ domains: ["a.example.com", "b.example.com", "c.example.com"] })]);
		const chip = await screen.findByRole("link", { name: /a\.example\.com/ });
		expect(chip.getAttribute("href")).toBe("https://a.example.com");
		expect(chip.getAttribute("target")).toBe("_blank");
		expect(chip.getAttribute("rel")).toContain("noopener");
		await user.click(screen.getByRole("button", { name: "2 more addresses" }));
		const more = await screen.findByRole("link", { name: /c\.example\.com/ });
		expect(more.getAttribute("href")).toBe("https://c.example.com");
	});

	it("names the server in a chip", async () => {
		setWidth(true);
		open([app()]);
		expect(await screen.findByTitle("Server: mac-docker")).toBeTruthy();
	});

	it("keeps an actions menu per row with the old destinations", async () => {
		setWidth(true);
		const user = userEvent.setup();
		open([app()]);
		await user.click(await screen.findByRole("button", { name: "Actions for storefront" }));
		expect(await screen.findByRole("menuitem", { name: "Open app" })).toBeTruthy();
		expect(screen.getByRole("menuitem", { name: "Logs" })).toBeTruthy();
		expect(screen.getByRole("menuitem", { name: "Domains" })).toBeTruthy();
	});

	it("marks an empty group with a sentence and a zero count", async () => {
		setWidth(true);
		open([app()]);
		await screen.findByRole("heading", { name: /^Databases/ });
		expect(screen.getByText(/No databases yet/)).toBeTruthy();
		expect(screen.queryByRole("table", { name: "Databases in production" })).toBeNull();
	});

	it("leads an empty environment to the New chooser", async () => {
		setWidth(true);
		open([]);
		expect(await screen.findByText("Nothing in production yet")).toBeTruthy();
		expect(screen.getByRole("link", { name: /New app or database/ }).getAttribute("href")).toBe(
			"/new?project=prj_1&env=env_1",
		);
	});

	it("hides the New actions without permission", async () => {
		setWidth(true);
		open([app(), database()], false);
		await screen.findByRole("heading", { name: /^Apps/ });
		expect(screen.queryByRole("button", { name: /New app/ })).toBeNull();
		expect(screen.queryByRole("link", { name: /New database/ })).toBeNull();
	});
});

describe("ServicesTable on a narrow screen", () => {
	it("renders cards, not a table, and keeps every link", async () => {
		setWidth(false);
		open([app({ domains: ["a.example.com", "b.example.com"] }), database()]);
		const list = await screen.findByRole("list", { name: "Apps in production" });
		expect(screen.queryByRole("table")).toBeNull();
		const card = within(list).getAllByRole("listitem")[0] as HTMLElement;
		expect(within(card).getByRole("link", { name: "storefront" })).toBeTruthy();
		expect(within(card).getByTitle("Server: mac-docker")).toBeTruthy();
		expect(within(card).getByRole("link", { name: /a\.example\.com/ })).toBeTruthy();
		await waitFor(() =>
			expect(screen.getByRole("link", { name: "main-db" }).getAttribute("href")).toBe(
				"/databases/svc_db",
			),
		);
	});
});

describe("ServicesTable layout choice", () => {
	afterEach(() => window.localStorage.clear());

	it("switches a wide screen from the table to a grid of cards and remembers it", async () => {
		setWidth(true);
		open([app(), database()]);
		expect(await screen.findByRole("table", { name: "Apps in production" })).toBeTruthy();

		await userEvent.click(screen.getByRole("radio", { name: "Grid" }));

		const list = await screen.findByRole("list", { name: "Apps in production" });
		expect(screen.queryByRole("table")).toBeNull();
		expect(list.className).toContain("grid");
		expect(within(list).getByRole("link", { name: "storefront" })).toBeTruthy();
		expect(window.localStorage.getItem("berth.services.view")).toBe("grid");
	});

	it("opens as a grid when that was the last choice", async () => {
		window.localStorage.setItem("berth.services.view", "grid");
		setWidth(true);
		open([app(), database()]);
		expect(await screen.findByRole("list", { name: "Databases in production" })).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
		expect(screen.getByRole("radio", { name: "Grid" }).getAttribute("aria-checked")).toBe("true");
	});

	it("offers no choice on a narrow screen, which always shows single-column cards", async () => {
		setWidth(false);
		open([app()]);
		const list = await screen.findByRole("list", { name: "Apps in production" });
		expect(screen.queryByRole("radio", { name: "Grid" })).toBeNull();
		expect(list.className).not.toContain("grid");
	});
});
