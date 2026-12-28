export const RESOURCES = {
	organization: ["read", "update", "delete"],
	/** `reset_password` creates a one-time reset link for another member; owners and admins by default. */
	member: ["read", "create", "update", "delete", "reset_password"],
	role: ["read", "create", "update", "delete"],
	project: ["read", "create", "update", "delete"],
	environment: ["read", "create", "update", "delete"],
	service: ["read", "create", "update", "delete", "deploy"],
	deployment: ["read", "cancel", "rollback"],
	domain: ["read", "create", "update", "delete"],
	certificate: ["read", "create", "delete", "reveal"],
	secret: ["read", "create", "update", "delete", "reveal"],
	node: ["read", "create", "update", "delete"],
	registry: ["read", "create", "update", "delete"],
	gitProvider: ["read", "create", "update", "delete"],
	backup: ["read", "create", "update", "delete", "run", "restore"],
	template: ["read", "deploy"],
	audit: ["read"],
	apiKey: ["read", "create", "delete"],
	settings: ["read", "update"],
	logs: ["read"],
	terminal: ["exec"],
	notification: ["read", "create", "update", "delete", "test"],
	schedule: ["read", "create", "update", "delete", "run"],
	dnsProvider: ["read", "create", "update", "delete", "test"],
	/** OpenID Connect sign-in: providers, role mapping and the enforce toggle. Owners and admins only by default. */
	sso: ["read", "create", "update", "delete", "test"],
	/** Built-in uptime checks, their incidents and maintenance windows. `test` runs a check once without recording it. */
	uptime: ["read", "create", "update", "delete", "test"],
	/** Public status pages. `publish` makes one reachable without signing in, so it is separate from editing. */
	statusPage: ["read", "create", "update", "delete", "publish"],
	/** Copying the data of another database server into a managed database. Needs `service:update` on the target as well; owners and admins by default. */
	database: ["import"],
	/** The control plane itself: instance info (`read`, owners and admins), the platform database backup (`backup`) and installing control plane or agent updates (`update`), both owners only. */
	platform: ["read", "backup", "update"],
} as const;

export type Resource = keyof typeof RESOURCES;
export type Action<R extends Resource = Resource> = (typeof RESOURCES)[R][number];
export type Permission = { [R in Resource]: `${R}:${Action<R>}` }[Resource];

export const ALL_PERMISSIONS: readonly Permission[] = (
	Object.entries(RESOURCES) as [Resource, readonly string[]][]
).flatMap(([resource, actions]) => actions.map((a) => `${resource}:${a}` as Permission));

const ALL = new Set<string>(ALL_PERMISSIONS);

export function isPermission(value: string): value is Permission {
	return ALL.has(value);
}

const READ_ONLY: Permission[] = ALL_PERMISSIONS.filter(
	(p) =>
		p.endsWith(":read") &&
		p !== "secret:read" &&
		p !== "audit:read" &&
		p !== "logs:read" &&
		p !== "platform:read" &&
		p !== "sso:read",
);

export const BUILTIN_ROLES = ["owner", "admin", "developer", "viewer"] as const;
export type BuiltinRole = (typeof BUILTIN_ROLES)[number];

const DEVELOPER: Permission[] = [
	...READ_ONLY,
	"logs:read",
	"secret:read",
	"project:create",
	"project:update",
	"environment:create",
	"environment:update",
	"service:create",
	"service:update",
	"service:deploy",
	"service:delete",
	"deployment:cancel",
	"deployment:rollback",
	"domain:create",
	"domain:update",
	"domain:delete",
	"secret:create",
	"secret:update",
	"secret:delete",
	"template:deploy",
	"backup:create",
	"backup:update",
	"backup:run",
	"schedule:create",
	"schedule:update",
	"schedule:delete",
	"schedule:run",
	"uptime:create",
	"uptime:update",
	"uptime:delete",
	"uptime:test",
];

const ADMIN: Permission[] = ALL_PERMISSIONS.filter(
	(p) =>
		p !== "organization:delete" &&
		p !== "terminal:exec" &&
		p !== "platform:backup" &&
		p !== "platform:update",
);

export const BUILTIN_ROLE_PERMISSIONS: Record<BuiltinRole, readonly Permission[]> = {
	owner: ALL_PERMISSIONS,
	admin: ADMIN,
	developer: DEVELOPER,
	viewer: READ_ONLY,
};

export function permissionsForBuiltinRole(role: string): ReadonlySet<Permission> | null {
	return (BUILTIN_ROLES as readonly string[]).includes(role)
		? new Set(BUILTIN_ROLE_PERMISSIONS[role as BuiltinRole])
		: null;
}

export function can<R extends Resource>(
	granted: ReadonlySet<Permission>,
	resource: R,
	action: Action<R>,
): boolean {
	return granted.has(`${resource}:${action}` as Permission);
}
