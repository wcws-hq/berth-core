import type { Violation } from "@wcws/shared";
import type { ApiErrorInfo } from "@/lib/trpc";

type IssueSeverity = "error" | "warn";

/** Where an issue came from: the local zod check, the service.preflight policy run, or a failed API call. */
type IssueOrigin = "form" | "policy" | "api";

export interface FieldIssue {
	/** Dotted spec path with row indexes, for example `ports.0.container` or `env.2.key`. "" is form-wide. */
	path: string;
	message: string;
	severity: IssueSeverity;
	origin: IssueOrigin;
	/** Violation code of a policy issue (`SECRET_NOT_FOUND`), for the few places that react to a specific one. */
	code?: string;
}

/** The only parts of the form that the path remapping has to look at (record keys become row indexes). */
export interface RecordRows {
	env: readonly { key: string }[];
	buildArgs: readonly { key: string }[];
}

export type IssueMap = Readonly<Record<string, readonly FieldIssue[]>>;

export const pathToString = (path: readonly PropertyKey[]): string =>
	path.map((p) => String(p)).join(".");

function rowIndex(rows: readonly { key: string }[], key: string): number {
	return rows.findIndex((r) => r.key === key);
}

/**
 * Spec paths address records by key (`env.NODE_ENV`) and arrays of strings by element
 * (`args.2`), while the form edits rows and textareas. This turns the former into the latter so an
 * issue lands on the control that produced it. `hint` says which cell of a record row to blame:
 * zod reports a bad key and a bad value on the same path, the code tells them apart.
 */
export function remapPath(path: string, rows: RecordRows, hint: "key" | "value" = "key"): string {
	const parts = path === "" ? [] : path.split(".");
	if (parts[0] === "env" && parts.length === 2) {
		const i = rowIndex(rows.env, parts[1] ?? "");
		return i < 0 ? "env" : `env.${i}.${hint}`;
	}
	if (parts[0] === "source" && parts[1] === "build" && parts[2] === "args" && parts.length === 4) {
		const i = rowIndex(rows.buildArgs, parts[3] ?? "");
		return i < 0 ? "source.build.args" : `source.build.args.${i}.${hint}`;
	}
	const last = parts[parts.length - 1];
	const parent = parts.slice(0, -1).join(".");
	const isIndex = last !== undefined && /^\d+$/.test(last);
	if (
		isIndex &&
		[
			"command",
			"args",
			"health.command",
			"security.capabilitiesAdd",
			"source.watchPaths",
			"releaseCommand",
		].includes(parent)
	) {
		return parent;
	}
	return parts.join(".");
}

export function violationToIssue(v: Violation, rows: RecordRows): FieldIssue {
	return {
		path: remapPath(v.path, rows, "key"),
		message: v.message,
		severity: v.severity === "warn" ? "warn" : "error",
		origin: "policy",
		code: v.code,
	};
}

/**
 * Failed create/update calls report bad input as `issues[{ path, message }]` relative to the
 * procedure input (`spec.ports.0.container`, `name`). Strip the `spec.` prefix so the paths match
 * the form. Anything without a usable path becomes a form-wide issue.
 */
export function apiErrorToIssues(info: ApiErrorInfo, rows: RecordRows): FieldIssue[] {
	if (info.issues.length === 0) {
		return [{ path: "", message: info.message, severity: "error", origin: "api" }];
	}
	return info.issues.map((i) => ({
		path: remapPath(i.path.replace(/^spec\.?/, ""), rows, "value"),
		message: i.message,
		severity: "error",
		origin: "api",
	}));
}

export function groupIssues(issues: readonly FieldIssue[]): IssueMap {
	const out: Record<string, FieldIssue[]> = {};
	for (const issue of issues) {
		const list = out[issue.path] ?? [];
		out[issue.path] = [...list, issue];
	}
	return out;
}

export function issuesAt(map: IssueMap, path: string): readonly FieldIssue[] {
	return map[path] ?? [];
}

/** Issues at `path` or anywhere below it (`ports` includes `ports.1.container`). */
export function issuesUnder(map: IssueMap, prefix: string): FieldIssue[] {
	return Object.entries(map)
		.filter(([p]) => p === prefix || p.startsWith(`${prefix}.`))
		.flatMap(([, list]) => list);
}

export const errorsOnly = (issues: readonly FieldIssue[]): FieldIssue[] =>
	issues.filter((i) => i.severity === "error");

/** Form-field errors (zod) are shown only once a section has been visited; policy and API issues always. */
export function visibleIssues(
	issues: readonly FieldIssue[],
	isRevealed: (path: string) => boolean,
): FieldIssue[] {
	return issues.filter((i) => i.origin !== "form" || isRevealed(i.path));
}

/**
 * First message per input field for dialogs that post a flat object. Bad input arrives as
 * `issues[{ path, message }]`; a conflict (duplicate name) is blamed on `conflictField`; anything
 * else lands under "" for a form-wide alert.
 */
export function apiFieldErrors(info: ApiErrorInfo, conflictField?: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const i of info.issues) out[i.path] ??= i.message;
	if (info.issues.length === 0) {
		out[info.code === "CONFLICT" && conflictField ? conflictField : ""] = info.message;
	}
	return out;
}
