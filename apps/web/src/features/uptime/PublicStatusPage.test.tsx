import { screen } from "@testing-library/react";
import { packDays } from "@wcws/shared";
import { Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { BUILT_IN_BRANDING } from "../branding/branding-model";
import { PublicStatusPage } from "./PublicStatusPage";
import type { PublicStatusView } from "./uptime-model";

const history = (states: ("operational" | "outage")[]) =>
	packDays(
		states.map((state, i) => ({
			date: `2026-03-${String(i + 1).padStart(2, "0")}`,
			state,
			uptime: state === "operational" ? 100 : 62.5,
		})),
	);

const fixture: PublicStatusView = {
	title: "Acme status",
	description: "Live status of the Acme platform.",
	overall: { state: "outage", headline: "Some systems are down" },
	generatedAt: "2026-03-10T12:00:00.000Z",
	groups: [
		{
			name: "Core",
			components: [
				{
					name: "Web app",
					state: "operational",
					uptime90: 99.99,
					history: history(["operational", "operational"]),
					latencyMs: 120,
				},
				{
					name: "Payments",
					state: "outage",
					uptime90: 97.5,
					history: history(["operational", "outage"]),
				},
			],
		},
	],
	incidents: {
		active: [
			{
				id: "abc123",
				title: "Payments are failing",
				status: "identified",
				impact: "down",
				affected: ["Payments"],
				startedAt: "2026-03-10T11:00:00.000Z",
				resolvedAt: null,
				updates: [
					{
						at: "2026-03-10T11:05:00.000Z",
						status: "investigating",
						message: "We are looking into it.",
					},
					{ at: "2026-03-10T11:30:00.000Z", status: "identified", message: "A provider is down." },
				],
			},
		],
		history: [
			{
				id: "old999",
				title: "Slow logins",
				status: "resolved",
				impact: "degraded",
				affected: ["Web app"],
				startedAt: "2026-03-02T08:00:00.000Z",
				resolvedAt: "2026-03-02T09:00:00.000Z",
				updates: [{ at: "2026-03-02T09:00:00.000Z", status: "resolved", message: "Fixed." }],
			},
		],
	},
	maintenance: {
		active: [],
		upcoming: [
			{
				id: "mnt1",
				title: "Database upgrade",
				message: "Brief read-only period.",
				affected: ["Payments"],
				startsAt: "2026-03-20T02:00:00.000Z",
				endsAt: "2026-03-20T03:00:00.000Z",
			},
		],
	},
};

function stubFetch(response: Response) {
	const fetchMock = vi.fn(async () => response);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

const renderPage = (slug: string) =>
	renderWithApi(
		<Routes>
			<Route path="/status/:slug" element={<PublicStatusPage />} />
		</Routes>,
		{
			"branding.get": () => ({
				...BUILT_IN_BRANDING,
				productName: "Acme Cloud",
				hidePoweredBy: true,
			}),
		},
		[],
		`/status/${slug}`,
	);

afterEach(() => vi.unstubAllGlobals());

describe("public status page", () => {
	it("renders the whole page from what the public endpoint returns, with no session calls", async () => {
		const fetchMock = stubFetch(Response.json(fixture));
		const view = renderPage("acme");

		expect(await screen.findByRole("heading", { level: 1, name: "Acme status" })).toBeTruthy();
		expect(screen.getByRole("status").textContent).toContain("Some systems are down");
		expect(screen.getByText("Web app")).toBeTruthy();
		expect(screen.getByText("Payments")).toBeTruthy();
		expect(screen.getByText("99.99%")).toBeTruthy();
		expect(screen.getByText("97.50%")).toBeTruthy();
		expect(screen.getByText("120 ms")).toBeTruthy();
		expect(screen.getByText("Payments are failing")).toBeTruthy();
		expect(screen.getByText("A provider is down.")).toBeTruthy();
		expect(screen.getByText("Database upgrade")).toBeTruthy();
		expect(screen.getByText("Slow logins")).toBeTruthy();

		expect(screen.getAllByRole("img", { name: /days/ }).length).toBeGreaterThanOrEqual(2);
		expect(screen.getByRole("link", { name: "Atom" }).getAttribute("href")).toBe(
			"/status/acme/feed.atom",
		);
		expect(screen.getByRole("link", { name: "JSON feed" }).getAttribute("href")).toBe(
			"/status/acme/feed.json",
		);
		// instance branding, and no authenticated calls
		expect(await screen.findByText("Acme Cloud")).toBeTruthy();
		expect(screen.queryByText(/Powered by/)).toBeNull();
		expect(view.calls.map((c) => c.path)).toEqual(["branding.get"]);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("/api/status/acme");
		expect(init.credentials).toBe("omit");
	});

	it("shows a designed not-found state for unknown, unpublished and invalid addresses alike", async () => {
		stubFetch(Response.json({ error: "Not found" }, { status: 404 }));
		renderPage("nope");
		expect(await screen.findByText("Status page not found")).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Atom" })).toBeNull();
	});

	it("shows an empty state for a page with no components yet", async () => {
		stubFetch(
			Response.json({
				...fixture,
				overall: { state: "unknown", headline: "No data yet" },
				groups: [],
				incidents: { active: [], history: [] },
				maintenance: { active: [], upcoming: [] },
			} satisfies PublicStatusView),
		);
		renderPage("acme");
		expect(await screen.findByText("No components are shown on this page yet.")).toBeTruthy();
		expect(screen.getByText("No incidents in this period.")).toBeTruthy();
	});
});
