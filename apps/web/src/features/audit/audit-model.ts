import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { AUDIT_ACTIONS } from "@wcws/shared";

export type AuditEntry = inferRouterOutputs<AppRouter>["audit"]["list"]["items"][number];

/** Sentinel for "no filter": Radix Select items cannot have an empty value. */
export const ANY = "any";

export const RESOURCE_TYPES = [
	"apiKey",
	"backup",
	"certificate",
	"database",
	"deployment",
	"dnsProvider",
	"domain",
	"environment",
	"gitProvider",
	"githubApp",
	"invitation",
	"member",
	"node",
	"notification_channel",
	"notification_rule",
	"organization",
	"project",
	"registry",
	"role",
	"schedule",
	"secret",
	"service",
	"ssoProvider",
	"template",
	"user",
	"webhook",
] as const;

type AuditActionName = (typeof AUDIT_ACTIONS)[number];

/**
 * A sentence for the actions whose code alone says little to someone reading the log. Entries without one show their
 * code, which is the stable name for filtering and export.
 */
const ACTION_LABELS = {
	"auth.sso_provisioned": "Account created on first single sign-on",
	"auth.sso_linked": "Account linked to a single sign-on provider",
	"auth.sso_unlinked": "Account unlinked from a single sign-on provider",
	"auth.password_reset_issue": "Password reset link created",
	"auth.password_reset_redeem": "Password changed with a reset link",
	"auth.password_reset_failed": "Password reset link refused or failed",
	"auth.2fa_reset": "Two-factor authentication turned off by the server operator",
	"githubApp.create": "GitHub App created",
	"githubApp.install": "GitHub App installed on an account",
	"dnsProvider.create": "DNS provider added",
	"dnsProvider.update": "DNS provider changed",
	"dnsProvider.delete": "DNS provider deleted",
	"dnsProvider.test": "DNS provider credentials tested",
	"sso.provider_create": "Single sign-on provider added",
	"sso.provider_update": "Single sign-on provider changed",
	"sso.provider_delete": "Single sign-on provider deleted",
	"sso.provider_test": "Single sign-on provider tested",
	"sso.enforce_update": "Single sign-on requirement changed",
	"branding.update": "Branding changed",
	"branding.asset_update": "Branding image replaced",
	"branding.asset_delete": "Branding image removed",
	"update.check": "Update check run",
	"update.configure": "Update settings changed",
	"update.apply": "Control plane update requested",
	"update.agent": "Agent update sent to a node",
	"database.password_rotate": "Database password changed",
	"database.external_access": "Database external access changed",
	"database.import_start": "Database import started",
	"database.import_finish": "Database import finished",
} satisfies Partial<Record<AuditActionName, string>>;

/** The sentence for an action, or the code itself when there is none. */
export function actionLabel(action: string): string {
	const labels: Readonly<Record<string, string>> = ACTION_LABELS;
	return labels[action] ?? action;
}

export interface AuditFilterState {
	action: string;
	resourceType: string;
	actorId: string;
	search: string;
	/** `YYYY-MM-DD` from a date input, interpreted in the browser's time zone. */
	from: string;
	to: string;
}

export const EMPTY_FILTERS: AuditFilterState = {
	action: ANY,
	resourceType: ANY,
	actorId: ANY,
	search: "",
	from: "",
	to: "",
};

interface AuditQuery {
	action?: (typeof AUDIT_ACTIONS)[number];
	resourceType?: string;
	actorId?: string;
	search?: string;
	from?: string;
	to?: string;
}

function startOfDay(day: string): Date | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!m) return null;
	const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
	return Number.isNaN(d.getTime()) ? null : d;
}

export type FilterResult = { ok: true; query: AuditQuery } | { ok: false; error: string };

/** Turns the filter bar into the `audit.list` input: whole local days become an inclusive ISO range. */
export function toAuditQuery(state: AuditFilterState): FilterResult {
	const query: AuditQuery = {};
	const action = AUDIT_ACTIONS.find((a) => a === state.action);
	if (action) query.action = action;
	if (state.resourceType !== ANY && state.resourceType) query.resourceType = state.resourceType;
	if (state.actorId !== ANY && state.actorId) query.actorId = state.actorId;
	const search = state.search.trim();
	if (search) query.search = search.slice(0, 100);

	const from = state.from ? startOfDay(state.from) : null;
	const toStart = state.to ? startOfDay(state.to) : null;
	if (state.from && !from) return { ok: false, error: "The start date is not valid." };
	if (state.to && !toStart) return { ok: false, error: "The end date is not valid." };
	if (from) query.from = from.toISOString();
	if (toStart) {
		const end = new Date(
			toStart.getFullYear(),
			toStart.getMonth(),
			toStart.getDate(),
			23,
			59,
			59,
			999,
		);
		query.to = end.toISOString();
	}
	if (from && toStart && from.getTime() > toStart.getTime()) {
		return { ok: false, error: "The start date is after the end date." };
	}
	return { ok: true, query };
}

export function hasActiveFilters(state: AuditFilterState): boolean {
	return (
		state.action !== ANY ||
		state.resourceType !== ANY ||
		state.actorId !== ANY ||
		state.search.trim() !== "" ||
		state.from !== "" ||
		state.to !== ""
	);
}

export type ActionTone = "neutral" | "accent" | "success" | "warn" | "danger" | "info";

export function actionTone(action: string): ActionTone {
	if (
		action === "auth.login_failed" ||
		action === "auth.password_reset_failed" ||
		action === "policy.violation"
	)
		return "danger";
	if (
		action.endsWith(".delete") ||
		action.endsWith(".remove") ||
		action.endsWith(".revoke") ||
		action.endsWith("_delete")
	)
		return "danger";
	if (
		action.startsWith("secret.") ||
		action === "certificate.reveal_key" ||
		action === "sso.enforce_update" ||
		action === "terminal.open"
	)
		return "warn";
	if (action.startsWith("auth.")) return "info";
	if (
		action.endsWith(".create") ||
		action.endsWith("_create") ||
		action === "service.deploy" ||
		action === "template.deploy"
	)
		return "success";
	return "neutral";
}

const CSV_COLUMNS = [
	"seq",
	"ts",
	"action",
	"actorType",
	"actorId",
	"actorLabel",
	"resourceType",
	"resourceId",
	"resourceName",
	"ip",
	"requestId",
	"hash",
	"metadata",
] as const;

/** Quote for CSV and neutralise spreadsheet formulas (a value starting with = + - @ would execute in Excel). */
export function csvCell(value: unknown): string {
	if (value === null || value === undefined) return "";
	let text = typeof value === "string" ? value : JSON.stringify(value);
	if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
	return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function entriesToCsv(entries: readonly AuditEntry[]): string {
	const rows = entries.map((e) =>
		CSV_COLUMNS.map((col) => csvCell(col === "metadata" ? e.metadata : e[col])).join(","),
	);
	return [CSV_COLUMNS.join(","), ...rows].join("\r\n");
}

export function entriesToJson(entries: readonly AuditEntry[]): string {
	return JSON.stringify(entries, null, 2);
}

export function exportFileName(kind: "json" | "csv", now = new Date()): string {
	return `berth-audit-${now.toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${kind}`;
}
