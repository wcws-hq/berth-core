import type { SectionKey } from "@/ui/section-map";
import type { TabBadge } from "@/ui/section-tabs";
import type { FieldIssue } from "./issues";

export interface TabBadgeInput {
	domains: number;
	/** Plain variables plus secrets. */
	environmentEntries: number;
	issues: readonly FieldIssue[];
	/** The editor holds changes that are not a saved revision. */
	dirty: boolean;
	/** A deployment of this service is queued or running. */
	deploying: boolean;
}

/**
 * What each service tab shows after its label: how many domains and environment entries there are,
 * whether the draft has problems or unsaved changes, and whether a deployment is in flight.
 */
export function serviceTabBadges(input: TabBadgeInput): Partial<Record<SectionKey, TabBadge>> {
	const out: Partial<Record<SectionKey, TabBadge>> = {};
	const errors = input.issues.filter((i) => i.severity === "error").length;
	const warnings = input.issues.length - errors;
	if (errors > 0) {
		out.configuration = { kind: "dot", tone: "danger", label: `${errors} to fix` };
	} else if (warnings > 0) {
		out.configuration = { kind: "dot", tone: "warn", label: `${warnings} to review` };
	} else if (input.dirty) {
		out.configuration = { kind: "dot", tone: "accent", label: "Unsaved changes" };
	}
	if (input.environmentEntries > 0) {
		out.environment = { kind: "count", value: input.environmentEntries, label: "entries" };
	}
	if (input.domains > 0) {
		out.domains = { kind: "count", value: input.domains, label: "domains" };
	}
	if (input.deploying) out.deployments = { kind: "live", label: "Deployment in progress" };
	return out;
}
