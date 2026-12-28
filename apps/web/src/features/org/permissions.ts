import { ALL_PERMISSIONS, isPermission, type Permission, RESOURCES } from "@wcws/shared";

type ResourceName = keyof typeof RESOURCES;

const RESOURCE_LABELS: Record<ResourceName, string> = {
	organization: "Organization",
	member: "Members",
	role: "Roles",
	project: "Projects",
	environment: "Environments",
	service: "Services",
	deployment: "Deployments",
	domain: "Domains",
	secret: "Secrets",
	certificate: "TLS certificates",
	node: "Servers and clusters",
	registry: "Registries",
	gitProvider: "Git providers",
	backup: "Backups",
	template: "Templates",
	audit: "Audit log",
	apiKey: "API keys",
	settings: "Settings",
	logs: "Platform logs",
	terminal: "Terminal",
	notification: "Notifications",
	schedule: "Schedules",
	database: "Databases",
	platform: "Control plane",
	dnsProvider: "DNS providers",
	sso: "Single sign-on",
	uptime: "Uptime checks",
	statusPage: "Status pages",
};

type ResourceState = "none" | "some" | "all";

export interface PermissionGroup {
	resource: ResourceName;
	label: string;
	state: ResourceState;
	actions: { action: string; permission: Permission; granted: boolean }[];
}

/** One group per resource, in the API's declaration order, with every action marked granted or not. */
export function groupPermissions(granted: Iterable<string>): PermissionGroup[] {
	const set = new Set(granted);
	return (Object.entries(RESOURCES) as [ResourceName, readonly string[]][]).map(
		([resource, actions]) => {
			const rows = actions.map((action) => {
				const permission = `${resource}:${action}` as Permission;
				return { action, permission, granted: set.has(permission) };
			});
			const count = rows.filter((r) => r.granted).length;
			return {
				resource,
				label: RESOURCE_LABELS[resource],
				state: count === 0 ? "none" : count === rows.length ? "all" : "some",
				actions: rows,
			};
		},
	);
}

function permissionsOfResource(resource: ResourceName): Permission[] {
	return RESOURCES[resource].map((a) => `${resource}:${a}` as Permission);
}

/** Immutable toggle of one permission. */
export function togglePermission(
	selected: ReadonlySet<Permission>,
	permission: Permission,
): Set<Permission> {
	const next = new Set(selected);
	if (next.has(permission)) next.delete(permission);
	else next.add(permission);
	return next;
}

/**
 * Toggle a whole resource. Only permissions in `allowed` can be added (a caller cannot grant what
 * they do not hold); removal is always allowed. A partly selected resource becomes fully selected.
 */
export function toggleResource(
	selected: ReadonlySet<Permission>,
	resource: ResourceName,
	allowed: ReadonlySet<Permission>,
): Set<Permission> {
	const all = permissionsOfResource(resource);
	const next = new Set(selected);
	const addable = all.filter((p) => allowed.has(p));
	const fullySelected = addable.length > 0 && addable.every((p) => next.has(p));
	if (fullySelected) for (const p of all) next.delete(p);
	else for (const p of addable) next.add(p);
	return next;
}

/** Stable, API-order list for sending to the server. */
export function orderedPermissions(selected: ReadonlySet<Permission>): Permission[] {
	return ALL_PERMISSIONS.filter((p) => selected.has(p));
}

export function toPermissionSet(list: readonly string[]): Set<Permission> {
	return new Set(list.filter(isPermission));
}
