import { createHash } from "node:crypto";
import {
	type Database,
	type StatusPageGroup,
	uptimeCheck,
	uptimeIncident,
	uptimeMaintenance,
} from "@wcws/db";
import type { IncidentImpact, IncidentStatus, PublicBranding, PublicState } from "@wcws/shared";
import { type PackedDays, packDays, STATUS_BAR_DAYS } from "@wcws/shared";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { checksInMaintenance, publicStateOf } from "./checks";
import { dayState, uptimePercent, worstState } from "./math";
import { bucketsSince, DAY_MS, dailyBuckets } from "./stats";

/** The most incidents and maintenance windows one page lists, so a page stays small however long it has run. */
const MAX_INCIDENTS = 50;
const MAX_UPCOMING = 10;
const UPCOMING_HORIZON_MS = 30 * DAY_MS;

export type StatusPageContent = {
	organizationId: string;
	title: string;
	description: string | null;
	hideLatency: boolean;
	historyDays: number;
	groups: StatusPageGroup[];
};

type PublicComponent = {
	name: string;
	state: PublicState;
	/** 90-day uptime as a percentage, or null before any answer counted. */
	uptime90: number | null;
	/** 90 days of daily state and uptime, packed (see `unpackDays`). */
	history: PackedDays;
	/** Latest answer time. Absent when the page hides latency. */
	latencyMs?: number;
};

type PublicIncidentUpdate = { at: string; status: IncidentStatus; message: string };

type PublicIncident = {
	/** Opaque: derived from the page address and the incident, not an internal id. */
	id: string;
	title: string;
	status: IncidentStatus;
	impact: IncidentImpact;
	affected: string[];
	startedAt: string;
	resolvedAt: string | null;
	updates: PublicIncidentUpdate[];
};

type PublicMaintenance = {
	id: string;
	title: string;
	message: string | null;
	affected: string[];
	startsAt: string;
	endsAt: string;
};

export type PublicStatusView = {
	title: string;
	description: string | null;
	overall: { state: PublicState; headline: string };
	generatedAt: string;
	groups: { name: string; components: PublicComponent[] }[];
	incidents: { active: PublicIncident[]; history: PublicIncident[] };
	maintenance: { active: PublicMaintenance[]; upcoming: PublicMaintenance[] };
	/** Only what the sign-in page already shows to anyone. */
	branding?: Pick<PublicBranding, "productName" | "accentColor" | "logoUrl" | "hidePoweredBy">;
};

const opaque = (slug: string, kind: string, id: string): string =>
	createHash("sha256").update(`${slug}\0${kind}\0${id}`).digest("hex").slice(0, 16);

const idArray = (ids: readonly string[]) =>
	sql`array[${sql.join(
		ids.map((id) => sql`${id}`),
		sql`, `,
	)}]::text[]`;

const SEVERITY_OF_IMPACT: Record<IncidentImpact, PublicState> = {
	down: "outage",
	degraded: "degraded",
};

function headlineFor(state: PublicState, states: readonly PublicState[]): string {
	switch (state) {
		case "operational":
			return "All systems operational";
		case "maintenance":
			return "Scheduled maintenance in progress";
		case "degraded":
			return "Some systems are degraded";
		case "outage":
			return states.every((s) => s === "outage") ? "Major outage" : "Partial outage";
		case "unknown":
			return "Status is not available yet";
	}
}

const AUTO_MESSAGE: Record<IncidentStatus, string> = {
	investigating: "We are investigating an outage.",
	identified: "The cause has been identified.",
	monitoring: "A fix is in place and we are monitoring.",
	resolved: "This incident has been resolved.",
};

/**
 * Everything a public status page shows, and nothing else. Only checks named in the page's groups are looked at, and
 * of them only a display name, a state, uptime numbers and (unless hidden) the latest latency leave. Host names, URLs,
 * ports, error text, node and service names and internal ids never do.
 */
export async function buildStatusView(
	db: Database,
	slug: string,
	page: StatusPageContent,
	nowMs: number,
): Promise<PublicStatusView> {
	const wanted = [...new Set(page.groups.flatMap((g) => g.components.map((c) => c.checkId)))];
	const checks =
		wanted.length === 0
			? []
			: await db
					.select()
					.from(uptimeCheck)
					.where(
						and(
							eq(uptimeCheck.organizationId, page.organizationId),
							inArray(uptimeCheck.id, wanted),
						),
					);
	const byId = new Map(checks.map((c) => [c.id, c]));
	const ids = checks.map((c) => c.id);
	const [maint, uptime, daily, incidentRows, maintenanceRows] = await Promise.all([
		checksInMaintenance(db, page.organizationId, ids, nowMs),
		bucketsSince(db, ids, nowMs - STATUS_BAR_DAYS * DAY_MS, nowMs),
		dailyBuckets(db, ids, STATUS_BAR_DAYS, nowMs),
		ids.length === 0
			? []
			: db
					.select()
					.from(uptimeIncident)
					.where(
						and(
							eq(uptimeIncident.organizationId, page.organizationId),
							sql`${uptimeIncident.checkIds} && ${idArray(ids)}`,
							sql`(${uptimeIncident.resolvedAt} is null or ${uptimeIncident.resolvedAt} >= ${new Date(nowMs - page.historyDays * DAY_MS).toISOString()}::timestamptz)`,
						),
					)
					.orderBy(desc(uptimeIncident.startedAt))
					.limit(MAX_INCIDENTS),
		ids.length === 0
			? []
			: db
					.select()
					.from(uptimeMaintenance)
					.where(
						and(
							eq(uptimeMaintenance.organizationId, page.organizationId),
							sql`${uptimeMaintenance.checkIds} && ${idArray(ids)}`,
							sql`${uptimeMaintenance.endsAt} > ${new Date(nowMs).toISOString()}::timestamptz`,
							sql`${uptimeMaintenance.startsAt} < ${new Date(nowMs + UPCOMING_HORIZON_MS).toISOString()}::timestamptz`,
						),
					)
					.orderBy(asc(uptimeMaintenance.startsAt))
					.limit(MAX_UPCOMING + MAX_INCIDENTS),
	]);

	// What an open, hand-written incident does to the components it names.
	const impacted = new Map<string, PublicState>();
	for (const inc of incidentRows) {
		if (inc.kind !== "manual" || inc.resolvedAt !== null) continue;
		for (const id of inc.checkIds) {
			impacted.set(id, worstState([impacted.get(id) ?? "unknown", SEVERITY_OF_IMPACT[inc.impact]]));
		}
	}

	// A check can be on the page once under its display name; the first mention wins.
	const nameOf = new Map<string, string>();
	for (const g of page.groups)
		for (const c of g.components) if (!nameOf.has(c.checkId)) nameOf.set(c.checkId, c.name);
	const affected = (checkIds: readonly string[]): string[] => [
		...new Set(
			checkIds.flatMap((id) => (nameOf.has(id) && byId.has(id) ? [nameOf.get(id) ?? ""] : [])),
		),
	];

	const groups = page.groups.map((g) => ({
		name: g.name,
		components: g.components.flatMap((c): PublicComponent[] => {
			const check = byId.get(c.checkId);
			if (!check) return [];
			const base = publicStateOf(check, maint.has(check.id), nowMs);
			const state = worstState([base, impacted.get(check.id) ?? "unknown"]);
			const bucket = uptime.get(check.id);
			const perDay = daily.byCheck.get(check.id);
			return [
				{
					name: c.name,
					state,
					uptime90: bucket ? uptimePercent(bucket) : null,
					history: packDays(
						daily.days.map((date) => {
							const b = perDay?.get(date);
							return b
								? { date, state: dayState(b), uptime: uptimePercent(b) }
								: { date, state: "unknown" as const, uptime: null };
						}),
					),
					...(page.hideLatency || check.lastLatencyMs === null
						? {}
						: { latencyMs: check.lastLatencyMs }),
				},
			];
		}),
	}));
	const states = groups.flatMap((g) => g.components.map((c) => c.state));
	// An outage or degradation outranks maintenance; "unknown" only wins when nothing is known at all.
	const overallState = states.length === 0 ? "unknown" : worstState(states);

	const incidents = incidentRows.flatMap((inc): PublicIncident[] => {
		const names = affected(inc.checkIds);
		if (names.length === 0) return [];
		const manual = inc.kind === "manual";
		const status: IncidentStatus = manual
			? inc.status
			: inc.resolvedAt
				? "resolved"
				: "investigating";
		return [
			{
				id: opaque(slug, "incident", inc.id),
				title: manual ? inc.title : `Outage: ${names.join(", ")}`,
				status,
				impact: inc.impact,
				affected: names,
				startedAt: inc.startedAt.toISOString(),
				resolvedAt: inc.resolvedAt ? inc.resolvedAt.toISOString() : null,
				updates: manual
					? inc.updates.map((u) => ({ at: u.at, status: u.status, message: u.message }))
					: inc.updates.map((u) => ({
							at: u.at,
							status: u.status,
							message: AUTO_MESSAGE[u.status],
						})),
			},
		];
	});

	const windows = maintenanceRows.flatMap((m): (PublicMaintenance & { live: boolean })[] => {
		const names = affected(m.checkIds);
		if (names.length === 0) return [];
		return [
			{
				id: opaque(slug, "maintenance", m.id),
				title: m.title,
				message: m.message,
				affected: names,
				startsAt: m.startsAt.toISOString(),
				endsAt: m.endsAt.toISOString(),
				live: m.startsAt.getTime() <= nowMs,
			},
		];
	});
	const strip = ({
		live: _live,
		...rest
	}: PublicMaintenance & { live: boolean }): PublicMaintenance => rest;

	return {
		title: page.title,
		description: page.description,
		overall: { state: overallState, headline: headlineFor(overallState, states) },
		generatedAt: new Date(nowMs).toISOString(),
		groups,
		incidents: {
			active: incidents.filter((i) => i.resolvedAt === null),
			history: incidents.filter((i) => i.resolvedAt !== null),
		},
		maintenance: {
			active: windows.filter((w) => w.live).map(strip),
			upcoming: windows
				.filter((w) => !w.live)
				.slice(0, MAX_UPCOMING)
				.map(strip),
		},
	};
}

/* ------------------------------------------------------------------ feeds */

type FeedEntry = {
	id: string;
	title: string;
	body: string;
	published: string;
	updated: string;
};

function feedEntries(view: PublicStatusView): FeedEntry[] {
	const incidents = [...view.incidents.active, ...view.incidents.history].map((i): FeedEntry => {
		const latest = i.updates.at(-1);
		const lines = [...i.updates].reverse().map((u) => `${u.status}: ${u.message}`);
		return {
			id: i.id,
			title: i.resolvedAt ? `[Resolved] ${i.title}` : i.title,
			body: [`Affected: ${i.affected.join(", ")}`, ...lines].join("\n"),
			published: i.startedAt,
			updated: latest?.at ?? i.resolvedAt ?? i.startedAt,
		};
	});
	const windows = [...view.maintenance.active, ...view.maintenance.upcoming].map(
		(m): FeedEntry => ({
			id: m.id,
			title: `[Maintenance] ${m.title}`,
			body: [
				`Affected: ${m.affected.join(", ")}`,
				`From ${m.startsAt} to ${m.endsAt}`,
				m.message ?? "",
			]
				.filter((l) => l !== "")
				.join("\n"),
			published: m.startsAt,
			updated: m.startsAt,
		}),
	);
	return [...incidents, ...windows].sort((a, b) => b.published.localeCompare(a.published));
}

/** JSON Feed 1.1 of the page's incidents and maintenance. */
export function toJsonFeed(view: PublicStatusView, pageUrl: string, feedUrl: string): string {
	return JSON.stringify({
		version: "https://jsonfeed.org/version/1.1",
		title: view.title,
		home_page_url: pageUrl,
		feed_url: feedUrl,
		...(view.description ? { description: view.description } : {}),
		items: feedEntries(view).map((e) => ({
			id: e.id,
			url: pageUrl,
			title: e.title,
			content_text: e.body,
			date_published: e.published,
			date_modified: e.updated,
		})),
	});
}

const xml = (s: string): string =>
	s.replace(
		/[&<>"']/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c] ?? c,
	);

/** Atom 1.0 feed of the same entries. Every value is escaped; nothing is passed through as markup. */
export function toAtomFeed(view: PublicStatusView, pageUrl: string, feedUrl: string): string {
	const entries = feedEntries(view);
	const updated = entries[0]?.updated ?? view.generatedAt;
	return [
		'<?xml version="1.0" encoding="utf-8"?>',
		'<feed xmlns="http://www.w3.org/2005/Atom">',
		`<title>${xml(view.title)}</title>`,
		`<id>${xml(feedUrl)}</id>`,
		`<link rel="self" href="${xml(feedUrl)}"/>`,
		`<link rel="alternate" href="${xml(pageUrl)}"/>`,
		`<updated>${xml(updated)}</updated>`,
		...entries.map((e) =>
			[
				"<entry>",
				`<title>${xml(e.title)}</title>`,
				`<id>urn:wcws:status:${xml(e.id)}</id>`,
				`<link href="${xml(pageUrl)}"/>`,
				`<published>${xml(e.published)}</published>`,
				`<updated>${xml(e.updated)}</updated>`,
				`<content type="text">${xml(e.body)}</content>`,
				"</entry>",
			].join(""),
		),
		"</feed>",
	].join("\n");
}
