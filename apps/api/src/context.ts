import { user as userTable } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { isPermission, type Permission } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { type Membership, membershipsOf, resolvePermissions } from "./access";
import type { Deps } from "./deps";

const log = getLogger("context");

export type SessionUser = { id: string; email: string; name: string };
type AuthMethod = "session" | "apiKey";

export type Context = {
	deps: Deps;
	requestId: string;
	ip: string;
	userAgent: string | null;
	/** Request headers; `resHeaders` is where procedures may add Set-Cookie. */
	headers: Headers;
	resHeaders: Headers;
	session: { id: string; activeOrganizationId: string | null } | null;
	user: SessionUser | null;
	via: AuthMethod | null;
	apiKeyId: string | null;
	memberships: Membership[];
	/** Active organization (session's, else the user's first membership). */
	org: Membership | null;
	/** Permissions in the active organization. Empty when unauthenticated. */
	perms: ReadonlySet<Permission>;
};

export type RequestInfo = { requestId: string; ip: string; headers: Headers; resHeaders: Headers };

function bearerKey(headers: Headers): string | null {
	const direct = headers.get("x-api-key");
	if (direct) return direct;
	const auth = headers.get("authorization");
	const match = auth?.match(/^Bearer\s+(wcws_\S+)$/i);
	return match?.[1] ?? null;
}

/** Organization an API key is bound to (stored in the key metadata when it is created). */
export function keyOrgId(metadata: unknown): string | null {
	let value = metadata;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return null;
		}
	}
	const id = (value as { organizationId?: unknown } | null)?.organizationId;
	return typeof id === "string" ? id : null;
}

export function parseKeyPermissions(raw: unknown): ReadonlySet<Permission> | null {
	if (raw === null || raw === undefined) return null;
	let value: unknown = raw;
	if (typeof raw === "string") {
		try {
			value = JSON.parse(raw);
		} catch {
			return new Set();
		}
	}
	if (typeof value !== "object" || value === null) return new Set();
	const out = new Set<Permission>();
	for (const [resource, actions] of Object.entries(value)) {
		if (!Array.isArray(actions)) continue;
		for (const action of actions) {
			const perm = `${resource}:${String(action)}`;
			if (isPermission(perm)) out.add(perm);
		}
	}
	return out;
}

const anonymous = (
	base: Omit<Context, "session" | "user" | "via" | "apiKeyId" | "memberships" | "org" | "perms">,
): Context => ({
	...base,
	session: null,
	user: null,
	via: null,
	apiKeyId: null,
	memberships: [],
	org: null,
	perms: new Set(),
});

/** Resolve who is calling: an API key (`Authorization: Bearer wcws_...` / `x-api-key`) or a session cookie. */
export async function createContext(deps: Deps, info: RequestInfo): Promise<Context> {
	const base = {
		deps,
		requestId: info.requestId,
		ip: info.ip,
		userAgent: info.headers.get("user-agent"),
		headers: info.headers,
		resHeaders: info.resHeaders,
	};

	let user: SessionUser | null = null;
	let session: Context["session"] = null;
	let via: AuthMethod | null = null;
	let apiKeyId: string | null = null;
	let keyPerms: ReadonlySet<Permission> | null = null;
	let keyOrg: string | null = null;

	const key = bearerKey(info.headers);
	if (key) {
		const result = await deps.auth.api.verifyApiKey({ body: { key } }).catch((err: unknown) => {
			log.warn({ err }, "api key verification failed");
			return null;
		});
		const record = result?.valid ? result.key : null;
		if (record) {
			const row = (
				await deps.db
					.select({ id: userTable.id, email: userTable.email, name: userTable.name })
					.from(userTable)
					.where(eq(userTable.id, record.referenceId))
					.limit(1)
			)[0];
			if (row) {
				user = row;
				via = "apiKey";
				apiKeyId = record.id;
				keyPerms = parseKeyPermissions(record.permissions) ?? new Set();
				keyOrg = keyOrgId(record.metadata);
			}
		}
	} else {
		const found = await deps.auth.api
			.getSession({ headers: info.headers })
			.catch((err: unknown) => {
				log.warn({ err }, "session lookup failed");
				return null;
			});
		if (found) {
			user = { id: found.user.id, email: found.user.email, name: found.user.name };
			session = {
				id: found.session.id,
				activeOrganizationId: found.session.activeOrganizationId ?? null,
			};
			via = "session";
		}
	}
	if (!user) return anonymous(base);

	const memberships = await membershipsOf(deps.db, user.id);
	// A key acts in exactly the organization it was created for, never in "the first one".
	const org =
		via === "apiKey"
			? (memberships.find((m) => m.orgId === keyOrg) ?? null)
			: (memberships.find((m) => m.orgId === session?.activeOrganizationId) ??
				memberships[0] ??
				null);
	let perms: ReadonlySet<Permission> = org
		? await resolvePermissions(deps.db, org.orgId, org.role)
		: new Set();
	if (keyPerms) {
		const scope = keyPerms;
		perms = new Set([...perms].filter((p) => scope.has(p)));
	}
	return { ...base, session, user, via, apiKeyId, memberships, org, perms };
}
