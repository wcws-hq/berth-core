import type { ServiceItem } from "@/features/services/service-groups";
import { type ServiceState, serviceState } from "@/features/services/service-state";
import { matchText } from "@/lib/search";

export interface PickerGroup {
	/** Project and environment ids joined, unique per heading. */
	key: string;
	label: string;
	/** Apps first, then databases, each by name. */
	services: ServiceItem[];
}

const byName = (a: ServiceItem, b: ServiceItem) => a.name.localeCompare(b.name);

/** The state a service list row shows: the dot and wording the picker uses. */
export const stateOfService = (s: ServiceItem): ServiceState =>
	serviceState({ lastDeployment: s.lastDeployment, desiredState: s.desiredState });

/** The services whose project, environment, name, kind or engine contain every word of the query. */
export function filterPickerServices(items: readonly ServiceItem[], query: string): ServiceItem[] {
	return items.filter(
		(s) =>
			matchText(
				query,
				[s.projectName, s.environmentName, s.name, s.kind, s.engine ?? ""].join(" "),
			) !== null,
	);
}

/** Services under their project and environment, headings in alphabetical order. */
export function groupForPicker(items: readonly ServiceItem[]): PickerGroup[] {
	const groups = new Map<string, PickerGroup & { sort: string }>();
	for (const s of items) {
		const key = `${s.projectId}/${s.environmentId}`;
		const group = groups.get(key) ?? {
			key,
			label: `${s.projectName} / ${s.environmentName}`,
			sort: `${s.projectName}\u0000${s.environmentName}`.toLowerCase(),
			services: [],
		};
		group.services.push(s);
		groups.set(key, group);
	}
	return [...groups.values()]
		.sort((a, b) => a.sort.localeCompare(b.sort))
		.map(({ sort: _sort, services, ...group }) => ({
			...group,
			services: [
				...services.filter((s) => s.kind !== "database").sort(byName),
				...services.filter((s) => s.kind === "database").sort(byName),
			],
		}));
}

/** What the page shows first: the first service that is running, otherwise the first one. Null for no services. */
export function defaultServiceId(items: readonly ServiceItem[]): string | null {
	const ordered = groupForPicker(items).flatMap((g) => g.services);
	const running = ordered.find((s) => stateOfService(s).label === "Running");
	return (running ?? ordered[0])?.id ?? null;
}

export interface LogsNotice {
	text: string;
	tone: ServiceState["tone"];
	/** False when the service cannot have output yet, so there is nothing to stream. */
	streams: boolean;
}

/**
 * What to tell someone looking at a service that is not running. Null when it is. A stopped or failed service can
 * still hold the output of its last container, so those keep streaming and show whatever history exists.
 */
export function logsNotice(item: ServiceItem): LogsNotice | null {
	const state = stateOfService(item);
	switch (state.label) {
		case "Not deployed":
			return {
				text: `${item.name} has never been deployed, so there is no output yet.`,
				tone: state.tone,
				streams: false,
			};
		case "Deploying":
			return {
				text: `${item.name} is being deployed right now. Output appears once its container starts.`,
				tone: state.tone,
				streams: true,
			};
		case "Stopped":
			return {
				text: `${item.name} is stopped. Showing the history the server still keeps, if there is any.`,
				tone: state.tone,
				streams: true,
			};
		case "Deploy failed":
			return {
				text: `The latest deployment of ${item.name} failed, so it may not be running. Showing the history the server still keeps, if there is any.`,
				tone: state.tone,
				streams: true,
			};
		default:
			return null;
	}
}
