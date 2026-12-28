import { packDays } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	addComponent,
	addGroup,
	barCells,
	barSummary,
	type CheckDto,
	checkStateView,
	emptyCheckForm,
	emptyMaintenanceForm,
	emptyStatusPageForm,
	formatUptime,
	formFromCheck,
	fromLocalInput,
	mapCheckErrors,
	moveComponent,
	publicUrl,
	removeComponent,
	slugFromTitle,
	sparkPoints,
	testOutcome,
	toCheckInput,
	toLocalInput,
	toMaintenanceCreate,
	toStatusPageInput,
	toTestInput,
	unusedChecks,
	validateCheckForm,
	validateMaintenanceForm,
	validateStatusPageForm,
} from "./uptime-model";

const days = (states: ("operational" | "outage" | "degraded")[]) =>
	packDays(
		states.map((state, i) => ({
			date: `2026-03-${String(i + 1).padStart(2, "0")}`,
			state,
			uptime: state === "operational" ? 100 : state === "degraded" ? 99.1 : 40,
		})),
	);

describe("uptime formatting", () => {
	it("rounds uptime down so almost-perfect never reads as 100", () => {
		expect(formatUptime(100)).toBe("100%");
		expect(formatUptime(99.996)).toBe("99.99%");
		expect(formatUptime(99.5)).toBe("99.50%");
		expect(formatUptime(null)).toBe("No data");
	});
});

describe("barCells", () => {
	it("pads a short history on the left so every bar is as wide as asked", () => {
		const cells = barCells(days(["operational", "outage"]), 5);
		expect(cells).toHaveLength(5);
		expect(cells.slice(0, 3).every((c) => c.date === "" && c.state === "unknown")).toBe(true);
		expect(cells[4]?.state).toBe("outage");
		expect(cells[4]?.label).toContain("40.00% uptime");
	});

	it("keeps only the newest days of a longer history", () => {
		const cells = barCells(days(["outage", "operational", "operational"]), 2);
		expect(cells.map((c) => c.state)).toEqual(["operational", "operational"]);
	});

	it("summarizes how many days were not healthy", () => {
		expect(barSummary(barCells(days(["operational", "operational"]), 2))).toBe(
			"2 days, no outages or degraded days",
		);
		expect(barSummary(barCells(days(["operational", "degraded", "outage"]), 3))).toBe(
			"3 days, 2 with an outage or degraded service",
		);
		expect(barSummary(barCells(days([]), 3))).toBe("No history yet");
	});
});

const check = (over: Partial<CheckDto>): CheckDto =>
	({
		id: "upc_1",
		name: "Storefront",
		type: "http",
		vantage: "control-plane",
		nodeId: null,
		serviceId: null,
		config: {
			type: "http",
			url: "https://shop.example.com/",
			method: "GET",
			expectStatus: "200-399",
			keyword: null,
			keywordMode: "present",
			followRedirects: false,
			verifyTls: true,
		},
		intervalSec: 60,
		timeoutSec: 10,
		retries: 2,
		latencyThresholdMs: null,
		tlsWarnDays: 14,
		tlsCriticalDays: 3,
		enabled: true,
		state: "up",
		displayState: "up",
		confirming: false,
		stale: false,
		samples: [],
		...over,
	}) as CheckDto;

describe("check state", () => {
	it("says so when an enabled check has no recent answer", () => {
		expect(
			checkStateView(check({ stale: true, lastCheckedAt: "2026-03-01T00:00:00Z" })).label,
		).toBe("No recent answer");
	});
	it("waits for the first answer of a new check instead of calling it stale", () => {
		const v = checkStateView(check({ stale: true, lastCheckedAt: null }));
		expect(v).toMatchObject({ label: "Waiting", tone: "neutral" });
	});
	it("shows a failure being confirmed without calling the check down", () => {
		const v = checkStateView(check({ confirming: true }));
		expect(v).toMatchObject({ label: "Up", detail: "confirming" });
	});
	it("shows paused and maintenance as they are, even when stale", () => {
		expect(checkStateView(check({ displayState: "paused", stale: true })).label).toBe("Paused");
		expect(checkStateView(check({ displayState: "maintenance" })).tone).toBe("info");
	});
	it("draws latency only for answers that succeeded, oldest first", () => {
		const samples = [
			{ at: "2026-03-01T00:02:00Z", latencyMs: 30, ok: true },
			{ at: "2026-03-01T00:01:00Z", latencyMs: 10, ok: true },
			{ at: "2026-03-01T00:03:00Z", latencyMs: 0, ok: false },
		];
		expect(sparkPoints(samples)).toEqual([10, 30]);
	});
});

describe("check form", () => {
	it("round-trips an http check through the form", () => {
		const c = check({ name: "Shop", latencyThresholdMs: 800 });
		const input = toCheckInput(formFromCheck(c));
		expect(input).toMatchObject({
			name: "Shop",
			vantage: "control-plane",
			nodeId: null,
			serviceId: null,
			intervalSec: 60,
			latencyThresholdMs: 800,
			config: { type: "http", url: "https://shop.example.com/", keyword: null },
		});
	});

	it("builds a tcp config and defaults tls-expiry to port 443", () => {
		const tcp = {
			...emptyCheckForm(),
			name: "db",
			type: "tcp" as const,
			host: "db.example.com",
			port: "5432",
		};
		expect(toCheckInput(tcp).config).toEqual({ type: "tcp", host: "db.example.com", port: 5432 });
		const tls = { ...tcp, type: "tls-expiry" as const, port: "" };
		expect(toCheckInput(tls).config).toEqual({
			type: "tls-expiry",
			host: "db.example.com",
			port: 443,
		});
	});

	it("explains what is wrong, field by field", () => {
		const errors = validateCheckForm({
			...emptyCheckForm(),
			url: "ftp://x",
			expectStatus: "ok",
			keyword: "ready",
			method: "HEAD",
			vantage: "node",
			intervalSec: "10",
			timeoutSec: "60",
		});
		expect(Object.keys(errors).sort()).toEqual([
			"expectStatus",
			"intervalSec",
			"keyword",
			"name",
			"nodeId",
			"timeoutSec",
			"url",
		]);
		expect(errors.timeoutSec).toMatch(/30|longer/);
	});

	it("accepts a node check bound to a service without choosing a node", () => {
		const form = {
			...emptyCheckForm("svc_1"),
			name: "api",
			url: "http://10.0.0.5:8080/health",
			vantage: "node" as const,
		};
		expect(validateCheckForm(form)).toEqual({});
		expect(toCheckInput(form)).toMatchObject({ nodeId: null, serviceId: "svc_1" });
	});

	it("requires warn above critical for tls checks", () => {
		const errors = validateCheckForm({
			...emptyCheckForm(),
			name: "cert",
			type: "tls-expiry",
			host: "example.com",
			tlsWarnDays: "3",
			tlsCriticalDays: "3",
		});
		expect(errors.tlsCriticalDays).toMatch(/lower than/);
	});

	it("sends only what a test needs", () => {
		const form = { ...emptyCheckForm(), name: "x", url: "https://a.example.com" };
		expect(Object.keys(toTestInput(form)).sort()).toEqual([
			"config",
			"nodeId",
			"serviceId",
			"timeoutSec",
			"vantage",
		]);
	});

	it("maps config.* API paths onto form fields", () => {
		expect(mapCheckErrors({ "config.url": "bad", name: "short", "": "x" })).toEqual({
			url: "bad",
			name: "short",
			"": "x",
		});
	});

	it("words a test answer", () => {
		expect(
			testOutcome({ available: true, result: { ok: true, statusCode: 200, latencyMs: 120 } }),
		).toEqual({ kind: "ok", text: "HTTP 200, 120 ms" });
		expect(
			testOutcome({ available: true, result: { ok: false, latencyMs: 2500, error: "Timed out." } }),
		).toEqual({ kind: "failed", text: "2.5 s, Timed out." });
		expect(testOutcome({ available: false, reason: "The server is offline." })).toEqual({
			kind: "unavailable",
			reason: "The server is offline.",
		});
	});
});

describe("maintenance form", () => {
	it("converts between local input text and instants", () => {
		const iso = "2026-03-10T14:30:00.000Z";
		expect(fromLocalInput(toLocalInput(iso))).toBe(iso);
		expect(fromLocalInput("")).toBeNull();
		expect(fromLocalInput("not a date")).toBeNull();
	});

	it("starts one hour ahead and lasts an hour", () => {
		const f = emptyMaintenanceForm(new Date("2026-03-10T10:20:00"));
		expect(f.startsAt).toBe("2026-03-10T11:00");
		expect(f.endsAt).toBe("2026-03-10T12:00");
	});

	it("refuses backwards, over-long and check-less windows", () => {
		const base = { ...emptyMaintenanceForm(), title: "Upgrade", checkIds: ["upc_1"] };
		expect(validateMaintenanceForm(base)).toEqual({});
		expect(
			validateMaintenanceForm({ ...base, startsAt: "2026-03-10T12:00", endsAt: "2026-03-10T11:00" })
				.endsAt,
		).toMatch(/after it starts/);
		expect(
			validateMaintenanceForm({ ...base, startsAt: "2026-03-01T00:00", endsAt: "2026-03-20T00:00" })
				.endsAt,
		).toMatch(/14 days/);
		expect(validateMaintenanceForm({ ...base, checkIds: [] }).checkIds).toBeDefined();
		expect(toMaintenanceCreate(base).startsAt).toMatch(/Z$/);
	});
});

describe("status page form", () => {
	const named = (checkId: string, name = checkId) => ({ checkId, name });

	it("adds, moves and removes components immutably", () => {
		const start = emptyStatusPageForm();
		const key = start.groups[0]?.key ?? "";
		const a = addComponent(addComponent(start.groups, key, named("a")), key, named("b"));
		expect(start.groups[0]?.components).toEqual([]);
		expect(moveComponent(a, key, "b", -1)[0]?.components.map((c) => c.checkId)).toEqual(["b", "a"]);
		expect(moveComponent(a, key, "a", -1)[0]?.components.map((c) => c.checkId)).toEqual(["a", "b"]);
		expect(removeComponent(a, key, "a")[0]?.components.map((c) => c.checkId)).toEqual(["b"]);
	});

	it("offers only checks that are not on the page yet", () => {
		const groups = addComponent(
			emptyStatusPageForm().groups,
			emptyStatusPageForm().groups[0]?.key ?? "",
			named("a"),
		);
		const first = addGroup(groups, "More");
		expect(unusedChecks([{ id: "a" }, { id: "b" }], first)).toEqual([{ id: "a" }, { id: "b" }]);
		const form = emptyStatusPageForm();
		const key = form.groups[0]?.key ?? "";
		expect(
			unusedChecks([{ id: "a" }, { id: "b" }], addComponent(form.groups, key, named("a"))),
		).toEqual([{ id: "b" }]);
	});

	it("rejects reserved and malformed addresses", () => {
		const base = { ...emptyStatusPageForm(), title: "Acme" };
		expect(validateStatusPageForm({ ...base, slug: "acme" })).toEqual({});
		expect(validateStatusPageForm({ ...base, slug: "status" }).slug).toMatch(/reserved/);
		expect(validateStatusPageForm({ ...base, slug: "Not Valid!" }).slug).toBeDefined();
		expect(
			validateStatusPageForm({ ...base, slug: "acme", historyDays: "400" }).historyDays,
		).toBeDefined();
	});

	it("leaves the id off new groups and keeps it on saved ones", () => {
		const form = { ...emptyStatusPageForm(), slug: "acme", title: "Acme" };
		const saved = { ...form, groups: form.groups.map((g) => ({ ...g, id: "grp1" })) };
		expect(toStatusPageInput(form).groups?.[0]).not.toHaveProperty("id");
		expect(toStatusPageInput(saved).groups?.[0]).toHaveProperty("id", "grp1");
	});

	it("derives a slug from a title and builds public links", () => {
		expect(slugFromTitle("  Acme: Cloud & API!  ")).toBe("acme-cloud-api");
		expect(publicUrl("https://ctl.example.com", "acme")).toBe(
			"https://ctl.example.com/status/acme",
		);
	});
});
