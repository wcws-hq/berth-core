import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import {
	DEFAULT_EXPECT_STATUS,
	HOSTNAME_RE,
	type IncidentImpact,
	type IncidentStatus,
	MAX_STATUS_COMPONENTS,
	MAX_STATUS_GROUPS,
	type PackedDays,
	type PublicState,
	parseStatusExpectation,
	STATUS_BAR_DAYS,
	STATUS_HISTORY_DAYS_DEFAULT,
	STATUS_HISTORY_DAYS_MAX,
	StatusSlugSchema,
	UPTIME_INTERVAL_DEFAULT_SEC,
	UPTIME_INTERVAL_MAX_SEC,
	UPTIME_INTERVAL_MIN_SEC,
	UPTIME_RETRIES_DEFAULT,
	UPTIME_RETRIES_MAX,
	UPTIME_TIMEOUT_DEFAULT_SEC,
	UPTIME_TIMEOUT_MAX_SEC,
	UPTIME_TLS_CRITICAL_DEFAULT_DAYS,
	UPTIME_TLS_WARN_DEFAULT_DAYS,
	type UptimeCheckType,
	type UptimeVantage,
	unpackDays,
} from "@wcws/shared";

type Outputs = inferRouterOutputs<AppRouter>["uptime"];
type Inputs = inferRouterInputs<AppRouter>["uptime"];

export type CheckDto = Outputs["check"]["list"]["items"][number];
export type IncidentDto = Outputs["incident"]["list"]["items"][number];
export type MaintenanceDto = Outputs["maintenance"]["list"]["items"][number];
export type StatusPageDto = Outputs["statusPage"]["list"]["items"][number];
export type UptimeSummary = Outputs["summary"];
export type PublicStatusView = Outputs["statusPage"]["preview"];
type DisplayState = CheckDto["displayState"];
export type CheckInput = Inputs["check"]["create"];
export type CheckTestInput = Inputs["check"]["test"];
export type StatusPageInput = Inputs["statusPage"]["create"];
export type StatusPagePreviewInput = Inputs["statusPage"]["preview"];

export type Tone = "neutral" | "accent" | "success" | "warn" | "danger" | "info";

/* ------------------------------------------------------------------ state */

const DISPLAY_STATE: Record<DisplayState, { label: string; tone: Tone }> = {
	up: { label: "Up", tone: "success" },
	degraded: { label: "Degraded", tone: "warn" },
	down: { label: "Down", tone: "danger" },
	unknown: { label: "Waiting", tone: "neutral" },
	maintenance: { label: "Maintenance", tone: "info" },
	paused: { label: "Paused", tone: "neutral" },
};

/** What a check shows when it is enabled but nothing has answered lately. */
export function checkStateView(
	check: Pick<CheckDto, "displayState" | "stale" | "confirming" | "lastCheckedAt">,
): {
	label: string;
	tone: Tone;
	detail: string | null;
} {
	const base = DISPLAY_STATE[check.displayState];
	if (check.displayState === "paused" || check.displayState === "maintenance") {
		return { ...base, detail: null };
	}
	if (check.stale) {
		return check.lastCheckedAt === null
			? { label: "Waiting", tone: "neutral", detail: "first answer pending" }
			: { label: "No recent answer", tone: "warn", detail: "stale" };
	}
	return { ...base, detail: check.confirming ? "confirming" : null };
}

export const PUBLIC_STATE: Record<PublicState, { label: string; tone: Tone; bar: string }> = {
	operational: { label: "Operational", tone: "success", bar: "bg-success" },
	degraded: { label: "Degraded", tone: "warn", bar: "bg-warn" },
	outage: { label: "Outage", tone: "danger", bar: "bg-danger" },
	maintenance: { label: "Maintenance", tone: "info", bar: "bg-info" },
	unknown: { label: "No data", tone: "neutral", bar: "bg-line-strong" },
};

/* ------------------------------------------------------------------ bar and numbers */

export interface BarCell {
	/** Empty for a day before the check existed. */
	date: string;
	state: PublicState;
	uptime: number | null;
	label: string;
}

/** Uptime to two decimals, rounded down so 99.996 never reads as a perfect 100. */
export function formatUptime(percent: number | null): string {
	if (percent === null) return "No data";
	if (percent >= 100) return "100%";
	const floored = Math.floor(Math.max(0, percent) * 100) / 100;
	return `${floored.toFixed(2)}%`;
}

export function formatLatency(ms: number | null): string {
	if (ms === null) return "-";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

const dayLabel = (cell: Pick<BarCell, "date" | "state" | "uptime">): string => {
	const state = PUBLIC_STATE[cell.state].label;
	if (cell.date === "") return "Before monitoring started";
	return cell.uptime === null
		? `${cell.date}: ${state}`
		: `${cell.date}: ${formatUptime(cell.uptime)} uptime, ${state.toLowerCase()}`;
};

/** The days of a packed bar, oldest first, padded on the left with empty days so every bar is `days` wide. */
export function barCells(packed: PackedDays, days: number = STATUS_BAR_DAYS): BarCell[] {
	const real = unpackDays(packed)
		.slice(-days)
		.map((d) => ({ ...d, label: dayLabel(d) }));
	const padding = Array.from({ length: Math.max(0, days - real.length) }, () => {
		const cell = { date: "", state: "unknown" as const, uptime: null };
		return { ...cell, label: dayLabel(cell) };
	});
	return [...padding, ...real];
}

/** One sentence for assistive technology: the bar's range and how many days were not fully healthy. */
export function barSummary(cells: readonly BarCell[]): string {
	const real = cells.filter((c) => c.date !== "");
	if (real.length === 0) return "No history yet";
	const bad = real.filter((c) => c.state === "outage" || c.state === "degraded").length;
	return bad === 0
		? `${real.length} days, no outages or degraded days`
		: `${real.length} days, ${bad} with an outage or degraded service`;
}

/** Latencies of the recent answers, oldest first, for the sparkline. Failed answers have no latency to draw. */
export function sparkPoints(samples: CheckDto["samples"]): number[] {
	return [...samples]
		.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
		.flatMap((s) => (s.ok ? [s.latencyMs] : []));
}

export const CHECK_TYPE_LABEL: Record<UptimeCheckType, string> = {
	http: "HTTP",
	tcp: "TCP port",
	"tls-expiry": "TLS certificate",
};

/** Where a check points, for members (the public page never shows this). */
export function checkTarget(check: Pick<CheckDto, "config">): string {
	const c = check.config;
	return c.type === "http" ? c.url : `${c.host}:${c.port}`;
}

/** The last answer in a few words. */
export function lastResultText(
	check: Pick<
		CheckDto,
		| "lastCheckedAt"
		| "lastStatusCode"
		| "lastTlsDaysLeft"
		| "lastError"
		| "lastLatencyMs"
		| "config"
	>,
): string {
	if (check.lastCheckedAt === null) return "Not checked yet";
	if (check.lastError) return check.lastError;
	if (check.config.type === "tls-expiry") {
		return check.lastTlsDaysLeft === null
			? "Certificate read"
			: `Certificate expires in ${check.lastTlsDaysLeft} days`;
	}
	if (check.config.type === "http" && check.lastStatusCode !== null) {
		return `HTTP ${check.lastStatusCode} in ${formatLatency(check.lastLatencyMs)}`;
	}
	return `Connected in ${formatLatency(check.lastLatencyMs)}`;
}

/* ------------------------------------------------------------------ check form */

export interface CheckFormValues {
	name: string;
	type: UptimeCheckType;
	vantage: UptimeVantage;
	nodeId: string;
	serviceId: string;
	url: string;
	method: "GET" | "HEAD";
	expectStatus: string;
	keyword: string;
	keywordMode: "present" | "absent";
	followRedirects: boolean;
	verifyTls: boolean;
	host: string;
	port: string;
	intervalSec: string;
	timeoutSec: string;
	retries: string;
	latencyThresholdMs: string;
	tlsWarnDays: string;
	tlsCriticalDays: string;
	enabled: boolean;
}

export function emptyCheckForm(serviceId = ""): CheckFormValues {
	return {
		name: "",
		type: "http",
		vantage: "control-plane",
		nodeId: "",
		serviceId,
		url: "",
		method: "GET",
		expectStatus: DEFAULT_EXPECT_STATUS,
		keyword: "",
		keywordMode: "present",
		followRedirects: false,
		verifyTls: true,
		host: "",
		port: "",
		intervalSec: String(UPTIME_INTERVAL_DEFAULT_SEC),
		timeoutSec: String(UPTIME_TIMEOUT_DEFAULT_SEC),
		retries: String(UPTIME_RETRIES_DEFAULT),
		latencyThresholdMs: "",
		tlsWarnDays: String(UPTIME_TLS_WARN_DEFAULT_DAYS),
		tlsCriticalDays: String(UPTIME_TLS_CRITICAL_DEFAULT_DAYS),
		enabled: true,
	};
}

export function formFromCheck(check: CheckDto): CheckFormValues {
	const base: CheckFormValues = {
		...emptyCheckForm(check.serviceId ?? ""),
		name: check.name,
		type: check.config.type,
		vantage: check.vantage,
		nodeId: check.nodeId ?? "",
		intervalSec: String(check.intervalSec),
		timeoutSec: String(check.timeoutSec),
		retries: String(check.retries),
		latencyThresholdMs: check.latencyThresholdMs === null ? "" : String(check.latencyThresholdMs),
		tlsWarnDays: String(check.tlsWarnDays),
		tlsCriticalDays: String(check.tlsCriticalDays),
		enabled: check.enabled,
	};
	const c = check.config;
	if (c.type === "http") {
		return {
			...base,
			url: c.url,
			method: c.method,
			expectStatus: c.expectStatus,
			keyword: c.keyword ?? "",
			keywordMode: c.keywordMode,
			followRedirects: c.followRedirects,
			verifyTls: c.verifyTls,
		};
	}
	return { ...base, host: c.host, port: String(c.port) };
}

const WHOLE = /^\d+$/;
const whole = (text: string): number | null =>
	WHOLE.test(text.trim()) ? Number(text.trim()) : null;

function rangeError(
	text: string,
	min: number,
	max: number,
	what: string,
	unit: string,
): string | undefined {
	const n = whole(text);
	return n === null || n < min || n > max
		? `${what} must be a whole number from ${min} to ${max}${unit}.`
		: undefined;
}

function isHttpUrl(text: string): boolean {
	try {
		const url = new URL(text.trim());
		return (
			(url.protocol === "https:" || url.protocol === "http:") &&
			url.username === "" &&
			url.password === "" &&
			url.hostname !== ""
		);
	} catch {
		return false;
	}
}

/** Field problems, keyed by form field. Empty when the form can be sent. */
export function validateCheckForm(v: CheckFormValues): Record<string, string> {
	const errors: Record<string, string> = {};
	const put = (key: string, message: string | undefined) => {
		if (message) errors[key] ??= message;
	};
	if (v.name.trim() === "") put("name", "Give the check a name.");
	else if (v.name.trim().length > 80) put("name", "The name can have at most 80 characters.");

	if (v.type === "http") {
		if (!isHttpUrl(v.url)) put("url", "Enter an http or https address without a user name.");
		if (parseStatusExpectation(v.expectStatus.trim()) === null) {
			put("expectStatus", 'Use status codes and ranges such as "200-299,301".');
		}
		if (v.keyword.trim() !== "" && v.method !== "GET") {
			put("keyword", "A keyword needs the GET method: HEAD has no body to search.");
		}
	} else {
		if (!HOSTNAME_RE.test(v.host.trim().toLowerCase())) {
			put("host", "Enter a host name or an IPv4 address.");
		}
		if (v.type === "tcp" || v.port.trim() !== "") {
			put("port", rangeError(v.port, 1, 65535, "The port", ""));
		}
	}
	if (v.vantage === "node" && v.nodeId === "" && v.serviceId === "") {
		put("nodeId", "Choose the node the check runs from.");
	}

	put(
		"intervalSec",
		rangeError(
			v.intervalSec,
			UPTIME_INTERVAL_MIN_SEC,
			UPTIME_INTERVAL_MAX_SEC,
			"The interval",
			" seconds",
		),
	);
	put("timeoutSec", rangeError(v.timeoutSec, 1, UPTIME_TIMEOUT_MAX_SEC, "The timeout", " seconds"));
	const interval = whole(v.intervalSec);
	const timeout = whole(v.timeoutSec);
	if (interval !== null && timeout !== null && timeout > interval) {
		put("timeoutSec", "The timeout cannot be longer than the interval.");
	}
	put("retries", rangeError(v.retries, 0, UPTIME_RETRIES_MAX, "Retries", ""));
	if (v.latencyThresholdMs.trim() !== "") {
		put("latencyThresholdMs", rangeError(v.latencyThresholdMs, 50, 60_000, "The threshold", " ms"));
	}
	if (v.type === "tls-expiry") {
		put("tlsWarnDays", rangeError(v.tlsWarnDays, 1, 365, "The warning threshold", " days"));
		put(
			"tlsCriticalDays",
			rangeError(v.tlsCriticalDays, 0, 365, "The critical threshold", " days"),
		);
		const warn = whole(v.tlsWarnDays);
		const critical = whole(v.tlsCriticalDays);
		if (warn !== null && critical !== null && critical >= warn) {
			put("tlsCriticalDays", "The critical threshold must be lower than the warning threshold.");
		}
	}
	return errors;
}

type CheckConfigInput = CheckInput["config"];

function configFromForm(v: CheckFormValues): CheckConfigInput {
	if (v.type === "http") {
		return {
			type: "http",
			url: v.url.trim(),
			method: v.method,
			expectStatus: v.expectStatus.trim() || DEFAULT_EXPECT_STATUS,
			keyword: v.keyword.trim() === "" ? null : v.keyword.trim(),
			keywordMode: v.keywordMode,
			followRedirects: v.followRedirects,
			verifyTls: v.verifyTls,
		};
	}
	if (v.type === "tcp") return { type: "tcp", host: v.host.trim(), port: Number(v.port) };
	return {
		type: "tls-expiry",
		host: v.host.trim(),
		port: v.port.trim() === "" ? 443 : Number(v.port),
	};
}

const bindingOf = (v: CheckFormValues) => ({
	vantage: v.vantage,
	nodeId: v.vantage === "node" && v.nodeId !== "" ? v.nodeId : null,
	serviceId: v.serviceId === "" ? null : v.serviceId,
});

/** The full check, for create and for update (update takes every field). Call after `validateCheckForm` passes. */
export function toCheckInput(v: CheckFormValues): CheckInput {
	return {
		name: v.name.trim(),
		...bindingOf(v),
		config: configFromForm(v),
		intervalSec: Number(v.intervalSec),
		timeoutSec: Number(v.timeoutSec),
		retries: Number(v.retries),
		latencyThresholdMs: v.latencyThresholdMs.trim() === "" ? null : Number(v.latencyThresholdMs),
		tlsWarnDays: Number(v.tlsWarnDays),
		tlsCriticalDays: Number(v.tlsCriticalDays),
		enabled: v.enabled,
	};
}

/** What "Test now" sends: only the fields that decide what is probed and from where. */
export function toTestInput(v: CheckFormValues): CheckTestInput {
	return { ...bindingOf(v), config: configFromForm(v), timeoutSec: Number(v.timeoutSec) };
}

/** The target fields of a form are valid, so a test can run before the rest of the form is complete. */
export function canTest(v: CheckFormValues): boolean {
	const errors = validateCheckForm(v);
	return ["url", "host", "port", "nodeId", "timeoutSec", "keyword", "expectStatus"].every(
		(k) => errors[k] === undefined,
	);
}

/** The API names fields `config.url`; the form calls them `url`. */
export function mapCheckErrors(raw: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [path, message] of Object.entries(raw)) {
		out[path.startsWith("config.") ? path.slice("config.".length) : path] ??= message;
	}
	return out;
}

export type TestOutcome =
	| { kind: "unavailable"; reason: string }
	| { kind: "ok" | "failed"; text: string };

/** The answer to "Test now" in a sentence. */
export function testOutcome(answer: Outputs["check"]["test"]): TestOutcome {
	if (!answer.available) return { kind: "unavailable", reason: answer.reason };
	const r = answer.result;
	const parts = [
		r.statusCode !== undefined && r.statusCode > 0 ? `HTTP ${r.statusCode}` : null,
		`${formatLatency(r.latencyMs)}`,
		r.tlsDaysLeft === undefined ? null : `certificate valid for ${r.tlsDaysLeft} days`,
		r.error ?? null,
	].filter((p): p is string => p !== null);
	return { kind: r.ok ? "ok" : "failed", text: parts.join(", ") };
}

/* ------------------------------------------------------------------ incidents and maintenance */

export const INCIDENT_STATUS_LABEL: Record<IncidentStatus, string> = {
	investigating: "Investigating",
	identified: "Identified",
	monitoring: "Monitoring",
	resolved: "Resolved",
};

export const INCIDENT_STATUS_TONE: Record<IncidentStatus, Tone> = {
	investigating: "danger",
	identified: "warn",
	monitoring: "info",
	resolved: "success",
};

export const IMPACT_LABEL: Record<IncidentImpact, string> = {
	degraded: "Degraded performance",
	down: "Outage",
};

export interface IncidentFormValues {
	title: string;
	message: string;
	impact: IncidentImpact;
	status: IncidentStatus;
	checkIds: string[];
}

export const emptyIncidentForm = (): IncidentFormValues => ({
	title: "",
	message: "",
	impact: "down",
	status: "investigating",
	checkIds: [],
});

export function validateIncidentForm(v: IncidentFormValues): Record<string, string> {
	const errors: Record<string, string> = {};
	if (v.title.trim() === "") errors.title = "Give the incident a title.";
	else if (v.title.trim().length > 120) errors.title = "The title can have at most 120 characters.";
	if (v.message.trim().length > 2000)
		errors.message = "The message can have at most 2000 characters.";
	if (v.checkIds.length === 0) errors.checkIds = "Choose at least one affected check.";
	return errors;
}

export type IncidentCreate = Inputs["incident"]["create"];
export type IncidentUpdate = Inputs["incident"]["update"];

export function toIncidentCreate(v: IncidentFormValues): IncidentCreate {
	return {
		title: v.title.trim(),
		message: v.message.trim() === "" ? null : v.message.trim(),
		impact: v.impact,
		status: v.status,
		checkIds: v.checkIds,
	};
}

/** An update posts the new status with its line for the timeline; unchanged fields are left out. */
export function toIncidentUpdate(incident: IncidentDto, v: IncidentFormValues): IncidentUpdate {
	const patch: IncidentUpdate = { id: incident.id, status: v.status };
	if (v.title.trim() !== incident.title) patch.title = v.title.trim();
	if (v.impact !== incident.impact) patch.impact = v.impact;
	const before = incident.checks.map((c) => c.id).sort();
	const after = [...v.checkIds].sort();
	if (before.join() !== after.join()) patch.checkIds = v.checkIds;
	if (v.message.trim() !== "") patch.message = v.message.trim();
	return patch;
}

export function formFromIncident(incident: IncidentDto): IncidentFormValues {
	return {
		title: incident.title,
		message: "",
		impact: incident.impact,
		status: incident.status,
		checkIds: incident.checks.map((c) => c.id),
	};
}

export interface MaintenanceFormValues {
	title: string;
	message: string;
	checkIds: string[];
	/** `datetime-local` text: local time, no offset. */
	startsAt: string;
	endsAt: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** An ISO instant as the local `YYYY-MM-DDTHH:mm` an input of type datetime-local takes. */
export function toLocalInput(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The ISO instant of a datetime-local value, or null when it is empty or not a date. */
export function fromLocalInput(text: string): string | null {
	if (text.trim() === "") return null;
	const d = new Date(text);
	return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function emptyMaintenanceForm(now: Date = new Date()): MaintenanceFormValues {
	const start = new Date(now.getTime() + 60 * 60_000);
	start.setMinutes(0, 0, 0);
	const end = new Date(start.getTime() + 60 * 60_000);
	return {
		title: "",
		message: "",
		checkIds: [],
		startsAt: toLocalInput(start.toISOString()),
		endsAt: toLocalInput(end.toISOString()),
	};
}

export function formFromMaintenance(m: MaintenanceDto): MaintenanceFormValues {
	return {
		title: m.title,
		message: m.message ?? "",
		checkIds: m.checks.map((c) => c.id),
		startsAt: toLocalInput(m.startsAt),
		endsAt: toLocalInput(m.endsAt),
	};
}

const MAX_MAINTENANCE_MS = 14 * 86_400_000;

export function validateMaintenanceForm(v: MaintenanceFormValues): Record<string, string> {
	const errors: Record<string, string> = {};
	if (v.title.trim() === "") errors.title = "Give the window a title.";
	else if (v.title.trim().length > 120) errors.title = "The title can have at most 120 characters.";
	if (v.message.trim().length > 2000)
		errors.message = "The message can have at most 2000 characters.";
	if (v.checkIds.length === 0) errors.checkIds = "Choose at least one check.";
	const start = fromLocalInput(v.startsAt);
	const end = fromLocalInput(v.endsAt);
	if (start === null) errors.startsAt = "Choose when the window starts.";
	if (end === null) errors.endsAt = "Choose when the window ends.";
	if (start !== null && end !== null) {
		const span = Date.parse(end) - Date.parse(start);
		if (span <= 0) errors.endsAt = "The window must end after it starts.";
		else if (span > MAX_MAINTENANCE_MS)
			errors.endsAt = "A maintenance window can last at most 14 days.";
	}
	return errors;
}

export type MaintenanceCreate = Inputs["maintenance"]["create"];

/** Call after `validateMaintenanceForm` passes. */
export function toMaintenanceCreate(v: MaintenanceFormValues): MaintenanceCreate {
	return {
		title: v.title.trim(),
		message: v.message.trim() === "" ? null : v.message.trim(),
		checkIds: v.checkIds,
		startsAt: fromLocalInput(v.startsAt) ?? "",
		endsAt: fromLocalInput(v.endsAt) ?? "",
	};
}

export const MAINTENANCE_PHASE: Record<MaintenanceDto["phase"], { label: string; tone: Tone }> = {
	active: { label: "In progress", tone: "info" },
	upcoming: { label: "Scheduled", tone: "accent" },
	past: { label: "Finished", tone: "neutral" },
};

/* ------------------------------------------------------------------ status page form */

export interface GroupValues {
	/** Stable in the editor so a row keeps its identity while it is renamed or moved. */
	key: string;
	/** The id the API gave the group, kept across edits. */
	id: string | null;
	name: string;
	components: { checkId: string; name: string }[];
}

export interface StatusPageFormValues {
	slug: string;
	title: string;
	description: string;
	hideLatency: boolean;
	historyDays: string;
	groups: GroupValues[];
}

let groupSeq = 0;
const nextKey = () => `g${++groupSeq}`;

export function emptyStatusPageForm(): StatusPageFormValues {
	return {
		slug: "",
		title: "",
		description: "",
		hideLatency: false,
		historyDays: String(STATUS_HISTORY_DAYS_DEFAULT),
		groups: [{ key: nextKey(), id: null, name: "Services", components: [] }],
	};
}

export function formFromStatusPage(page: StatusPageDto): StatusPageFormValues {
	return {
		slug: page.slug,
		title: page.title,
		description: page.description ?? "",
		hideLatency: page.hideLatency,
		historyDays: String(page.historyDays),
		groups: page.groups.map((g) => ({
			key: nextKey(),
			id: g.id,
			name: g.name,
			components: g.components.map((c) => ({ checkId: c.checkId, name: c.name })),
		})),
	};
}

export const addGroup = (groups: readonly GroupValues[], name = "New group"): GroupValues[] => [
	...groups,
	{ key: nextKey(), id: null, name, components: [] },
];

export const removeGroup = (groups: readonly GroupValues[], key: string): GroupValues[] =>
	groups.filter((g) => g.key !== key);

export const renameGroup = (
	groups: readonly GroupValues[],
	key: string,
	name: string,
): GroupValues[] => groups.map((g) => (g.key === key ? { ...g, name } : g));

export const addComponent = (
	groups: readonly GroupValues[],
	key: string,
	component: { checkId: string; name: string },
): GroupValues[] =>
	groups.map((g) => (g.key === key ? { ...g, components: [...g.components, component] } : g));

export const removeComponent = (
	groups: readonly GroupValues[],
	key: string,
	checkId: string,
): GroupValues[] =>
	groups.map((g) =>
		g.key === key ? { ...g, components: g.components.filter((c) => c.checkId !== checkId) } : g,
	);

export const renameComponent = (
	groups: readonly GroupValues[],
	key: string,
	checkId: string,
	name: string,
): GroupValues[] =>
	groups.map((g) =>
		g.key === key
			? { ...g, components: g.components.map((c) => (c.checkId === checkId ? { ...c, name } : c)) }
			: g,
	);

/** Moves a component one place up (-1) or down (1) inside its group; at the edge nothing changes. */
export function moveComponent(
	groups: readonly GroupValues[],
	key: string,
	checkId: string,
	direction: -1 | 1,
): GroupValues[] {
	return groups.map((g) => {
		if (g.key !== key) return g;
		const from = g.components.findIndex((c) => c.checkId === checkId);
		const to = from + direction;
		const moving = g.components[from];
		const target = g.components[to];
		if (from < 0 || moving === undefined || target === undefined) return g;
		const next = [...g.components];
		next[from] = target;
		next[to] = moving;
		return { ...g, components: next };
	});
}

/** Checks not yet on the page: a check can be shown only once. */
export function unusedChecks<T extends { id: string }>(
	checks: readonly T[],
	groups: readonly GroupValues[],
): T[] {
	const used = new Set(groups.flatMap((g) => g.components.map((c) => c.checkId)));
	return checks.filter((c) => !used.has(c.id));
}

export function validateStatusPageForm(v: StatusPageFormValues): Record<string, string> {
	const errors: Record<string, string> = {};
	const slug = StatusSlugSchema.safeParse(v.slug);
	if (!slug.success) {
		errors.slug = slug.error.issues[0]?.message ?? "Enter an address.";
	}
	if (v.title.trim() === "") errors.title = "Give the page a title.";
	else if (v.title.trim().length > 80) errors.title = "The title can have at most 80 characters.";
	if (v.description.trim().length > 500) {
		errors.description = "The description can have at most 500 characters.";
	}
	const days = whole(v.historyDays);
	if (days === null || days < 1 || days > STATUS_HISTORY_DAYS_MAX) {
		errors.historyDays = `History must be 1 to ${STATUS_HISTORY_DAYS_MAX} days.`;
	}
	if (v.groups.length > MAX_STATUS_GROUPS) {
		errors.groups = `A page can have at most ${MAX_STATUS_GROUPS} groups.`;
	}
	if (v.groups.some((g) => g.name.trim() === "")) errors.groups = "Every group needs a name.";
	const components = v.groups.flatMap((g) => g.components);
	if (components.length > MAX_STATUS_COMPONENTS) {
		errors.groups = `A page can show at most ${MAX_STATUS_COMPONENTS} components.`;
	}
	if (components.some((c) => c.name.trim() === "")) {
		errors.groups = "Every component needs a display name.";
	}
	return errors;
}

const groupsInput = (v: StatusPageFormValues): NonNullable<StatusPageInput["groups"]> =>
	v.groups.map((g) => ({
		...(g.id === null ? {} : { id: g.id }),
		name: g.name.trim(),
		components: g.components.map((c) => ({ checkId: c.checkId, name: c.name.trim() })),
	}));

/** Call after `validateStatusPageForm` passes. */
export function toStatusPageInput(v: StatusPageFormValues): StatusPageInput {
	return {
		slug: v.slug.trim().toLowerCase(),
		title: v.title.trim(),
		description: v.description.trim() === "" ? null : v.description.trim(),
		hideLatency: v.hideLatency,
		historyDays: Number(v.historyDays),
		groups: groupsInput(v),
	};
}

export function toPreviewInput(v: StatusPageFormValues): StatusPagePreviewInput {
	const days = whole(v.historyDays);
	return {
		title: v.title.trim() === "" ? "Status" : v.title.trim(),
		description: v.description.trim() === "" ? null : v.description.trim(),
		hideLatency: v.hideLatency,
		historyDays:
			days === null
				? STATUS_HISTORY_DAYS_DEFAULT
				: Math.min(Math.max(days, 1), STATUS_HISTORY_DAYS_MAX),
		groups: groupsInput({
			...v,
			groups: v.groups.map((g) => ({
				...g,
				name: g.name.trim() === "" ? "Group" : g.name,
				components: g.components.map((c) => ({
					...c,
					name: c.name.trim() === "" ? "Component" : c.name,
				})),
			})),
		}),
	};
}

/** Slugs with the page's own words dropped: lowercase letters, digits and dashes. */
export function slugFromTitle(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
}

export const publicUrl = (origin: string, slug: string): string => `${origin}/status/${slug}`;
export const feedUrl = (origin: string, slug: string, kind: "json" | "atom"): string =>
	`${origin}/status/${slug}/feed.${kind}`;

/** A page that has no checks yet or was not saved cannot be shown to anyone usefully. */
export const pageComponentCount = (page: Pick<StatusPageDto, "groups">): number =>
	page.groups.reduce((n, g) => n + g.components.length, 0);

/* ------------------------------------------------------------------ public page */

/** Where a visitor reads the page: loading, found, or not found (unknown, unpublished or invalid addresses alike). */
export type PublicLoad = { kind: "ok"; view: PublicStatusView } | { kind: "not-found" };

export async function fetchPublicStatus(slug: string, signal?: AbortSignal): Promise<PublicLoad> {
	const res = await fetch(`/api/status/${encodeURIComponent(slug)}`, {
		credentials: "omit",
		headers: { accept: "application/json" },
		...(signal ? { signal } : {}),
	});
	if (res.status === 404) return { kind: "not-found" };
	if (!res.ok) throw new Error(`The status page could not be loaded (${res.status}).`);
	const view: PublicStatusView = await res.json();
	return { kind: "ok", view };
}

export function formatWhen(iso: string): string {
	const d = new Date(iso);
	return Number.isNaN(d.getTime())
		? ""
		: new Intl.DateTimeFormat(undefined, {
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
			}).format(d);
}
