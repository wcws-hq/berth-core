import type { ComponentType } from "react";
import type { ConfigSectionKey } from "@/ui/section-map";
import type { FieldIssue } from "../issues";
import { AdvancedSection } from "./AdvancedSection";
import { BasicAuthSection } from "./BasicAuthSection";
import { ConfigFilesSection } from "./ConfigFilesSection";
import { EnvironmentSection } from "./EnvironmentSection";
import { DomainsSection, PortsSection, VolumesSection } from "./ListSections";
import { PublishedPortsSection } from "./PublishedPortsSection";
import { RedirectsSection } from "./RedirectsSection";
import {
	HealthSection,
	PlacementSection,
	ResourcesSection,
	SecuritySection,
	StrategySection,
} from "./RuntimeSections";
import { ScalingSection } from "./ScalingSection";
import { SourceSection } from "./SourceSection";
import type { SectionProps } from "./types";

export type SectionId = ConfigSectionKey;

export interface SectionDef {
	id: SectionId;
	Component: ComponentType<SectionProps>;
	/** Spec paths (and the service name) that belong to the section, so issues can be routed to it. */
	paths: readonly string[];
	/** A path pattern that belongs to this section even though a broader section owns its prefix. */
	claim?: RegExp;
}

/** Label, icon, colour and description of a section live in `@/ui/section-map`. */
export const SECTIONS: readonly SectionDef[] = [
	{
		id: "source",
		Component: SourceSection,
		paths: ["name", "source"],
	},
	{
		id: "placement",
		Component: PlacementSection,
		paths: ["nodeId", "replicas", "exposure"],
	},
	{ id: "ports", Component: PortsSection, paths: ["ports"] },
	{
		id: "publishedPorts",
		Component: PublishedPortsSection,
		paths: [],
		claim: /^ports\.\d+\.publish(\.|$)/,
	},
	{
		id: "environment",
		Component: EnvironmentSection,
		paths: ["env", "secretEnv", "databaseLinks"],
	},
	{ id: "resources", Component: ResourcesSection, paths: ["resources"] },
	{ id: "volumes", Component: VolumesSection, paths: ["volumes"] },
	{
		id: "configFiles",
		Component: ConfigFilesSection,
		paths: ["configMounts"],
	},
	{ id: "domains", Component: DomainsSection, paths: ["domains"] },
	{
		id: "redirects",
		Component: RedirectsSection,
		paths: ["redirects", "wwwRedirect"],
	},
	{ id: "basicAuth", Component: BasicAuthSection, paths: ["basicAuth"] },
	{ id: "health", Component: HealthSection, paths: ["health"] },
	{ id: "strategy", Component: StrategySection, paths: ["strategy"] },
	{ id: "scaling", Component: ScalingSection, paths: ["scaling"] },
	{ id: "security", Component: SecuritySection, paths: ["security"] },
	{
		id: "advanced",
		Component: AdvancedSection,
		paths: [
			"command",
			"args",
			"workdir",
			"ulimits",
			"restartPolicy",
			"user",
			"hostname",
			"extraNetworks",
			"releaseCommand",
			"releaseTimeoutSec",
		],
	},
];

/** The sections shown on the Domains tab: everything that decides how traffic reaches the service. */
export const DOMAIN_TAB_SECTIONS: readonly SectionId[] = [
	"domains",
	"redirects",
	"basicAuth",
	"publishedPorts",
];

export const sectionById = (id: SectionId): SectionDef => {
	const def = SECTIONS.find((s) => s.id === id);
	if (!def) throw new Error(`unknown section ${id}`);
	return def;
};

/** The section that owns a field path, or null for form-wide issues. */
export function sectionForPath(path: string): SectionId | null {
	const claimed = SECTIONS.find((s) => s.claim?.test(path));
	if (claimed) return claimed.id;
	for (const s of SECTIONS) {
		if (s.paths.some((p) => path === p || path.startsWith(`${p}.`))) return s.id;
	}
	return null;
}

/** Sections the given paths touch, in display order. */
export function sectionsWithPaths(paths: Iterable<string>): Set<SectionId> {
	const out = new Set<SectionId>();
	for (const p of paths) {
		const id = sectionForPath(p);
		if (id) out.add(id);
	}
	return out;
}

export interface SectionIssueCount {
	errors: number;
	warnings: number;
}

/** Issues per section, for the dots in the configuration sidebar. Form-wide issues belong to none. */
export function issueCountsBySection(
	issues: Readonly<Record<string, readonly FieldIssue[]>>,
): Partial<Record<SectionId, SectionIssueCount>> {
	const out: Partial<Record<SectionId, SectionIssueCount>> = {};
	for (const [path, list] of Object.entries(issues)) {
		const id = sectionForPath(path);
		if (!id) continue;
		const count = out[id] ?? { errors: 0, warnings: 0 };
		for (const issue of list) {
			if (issue.severity === "error") count.errors += 1;
			else count.warnings += 1;
		}
		out[id] = count;
	}
	return out;
}
