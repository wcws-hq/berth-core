import { initTRPC, TRPCError } from "@trpc/server";
import { type ScopedRepo, scoped, type Tx } from "@wcws/db";
import { getLogger, withLogContext } from "@wcws/logger";
import { type Action, isPermission, type Permission, type Resource } from "@wcws/shared";
import type { Membership } from "./access";
import { audit } from "./audit";
import type { Context, SessionUser } from "./context";
import { errorData, toTrpcError } from "./errors";
import { requireOperatorPermission } from "./operator";
import { addressKey, type RateRule } from "./rate-limit";
import { releaseWhenDone } from "./stream-slots";

const log = getLogger("trpc");

export type RateLimitMeta = RateRule & { name: string };

type PermissionTuple = { [R in Resource]: readonly [R, Action<R>] }[Resource];

/**
 * Access metadata every procedure MUST declare through its builder. Exactly one of
 * `perm`, `anyPerm`, `public`, `authenticated` is set; anything else is rejected at call time (fail closed)
 * and by the route-wiring test.
 */
export type ProcedureMeta = {
	perm?: PermissionTuple;
	/** Holding any one of these is enough. */
	anyPerm?: readonly PermissionTuple[];
	public?: true;
	authenticated?: true;
	/** Per-caller limit (user id, or IP for public procedures) for expensive procedures. */
	rateLimit?: RateLimitMeta;
};

export function metaKinds(meta: ProcedureMeta | undefined): number {
	return [meta?.perm, meta?.anyPerm, meta?.public, meta?.authenticated].filter(Boolean).length;
}

const t = initTRPC
	.context<Context>()
	.meta<ProcedureMeta>()
	.create({
		errorFormatter({ shape, error }) {
			return {
				...shape,
				// Never expose stacks or raw internal messages.
				data: { code: shape.data.code, httpStatus: shape.data.httpStatus, ...errorData(error) },
			};
		},
	});

export const router = t.router;
export const mergeRouters = t.mergeRouters;
export const createCallerFactory = t.createCallerFactory;

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
	typeof value === "object" && value !== null && Symbol.asyncIterator in value;

const guard = t.middleware(async ({ ctx, meta, path, type, next }) => {
	if (metaKinds(meta) !== 1) {
		log.error({ path }, "procedure has no valid access metadata; refusing to run it");
		throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Procedure is not configured" });
	}
	if (meta?.rateLimit) {
		const { name, ...rule } = meta.rateLimit;
		const result = ctx.deps.limiter.hit(`proc:${name}:${ctx.user?.id ?? addressKey(ctx.ip)}`, rule);
		if (!result.ok) {
			throw new TRPCError({
				code: "TOO_MANY_REQUESTS",
				message: `Too many requests. Try again in ${result.retryAfterSec}s.`,
			});
		}
	}
	if (!meta?.public) {
		if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in required" });
		const required = meta?.perm ? [meta.perm] : (meta?.anyPerm ?? []);
		if (required.length > 0) {
			const permissions = required.map((p) => `${p[0]}:${p[1]}`);
			if (!permissions.every(isPermission)) {
				log.error({ path, permissions }, "procedure declares an unknown permission");
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message: "Procedure is not configured",
				});
			}
			if (!ctx.org) throw new TRPCError({ code: "FORBIDDEN", message: "No active organization" });
			if (!permissions.some((p) => ctx.perms.has(p as Permission))) {
				log.warn(
					{ path, permissions, userId: ctx.user.id, orgId: ctx.org.orgId },
					"permission denied",
				);
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You do not have permission to do this",
				});
			}
		}
	}
	// Live streams hold a socket and a subscription for as long as the page stays open: cap them.
	let release: (() => void) | undefined;
	if (type === "subscription" && ctx.user) {
		const slot = ctx.deps.streams.acquire(ctx.user.id, ctx.org?.orgId ?? null);
		if (!slot) {
			log.warn({ path, userId: ctx.user.id }, "live stream cap reached");
			throw new TRPCError({
				code: "TOO_MANY_REQUESTS",
				message: "Too many live streams are open. Close other tabs and try again.",
			});
		}
		release = slot;
	}
	const result = await withLogContext(
		{ ...(ctx.user ? { userId: ctx.user.id } : {}), ...(ctx.org ? { orgId: ctx.org.orgId } : {}) },
		() => next(),
	).catch((err: unknown) => {
		release?.();
		throw err;
	});
	if (!result.ok) {
		release?.();
		throw toTrpcError(result.error);
	}
	if (release && isAsyncIterable(result.data)) {
		return { ...result, data: releaseWhenDone(result.data, release) };
	}
	release?.();
	return result;
});

const base = t.procedure.use(guard);

/** No session required. Use sparingly (setup, invitation preview). Add `.meta({ rateLimit })` for abuse-prone ones. */
export const publicProcedure = base.meta({ public: true });

export type AuthedContext = Context & { user: SessionUser };

/** Any signed-in user, no organization needed (profile, invitations). */
export const authedProcedure = base.meta({ authenticated: true }).use(({ ctx, next }) => {
	if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sign in required" });
	return next({ ctx: { ...ctx, user: ctx.user } satisfies AuthedContext });
});

export type OrgContext = AuthedContext & {
	org: Membership;
	/** Org-scoped repository on the pool. Inside a mutation use the `repo` given to `withTx` instead. */
	repo: ScopedRepo;
	/** Run `fn` in one transaction with an org-scoped repository bound to it; audit entries go in the same one. */
	withTx<T>(fn: (tx: Tx, repo: ScopedRepo) => Promise<T>): Promise<T>;
};

/**
 * Signed-in user holding `resource:action` in the active organization. `ctx.org` and `ctx.repo`
 * (a repository that forces `organization_id` on every query) are guaranteed.
 */
export function orgProcedure<R extends Resource>(resource: R, action: Action<R>) {
	return withOrg(base.meta({ perm: [resource, action] as ProcedureMeta["perm"] }));
}

/**
 * Like `orgProcedure`, for capabilities that act on the whole instance rather than on one tenant (platform backup,
 * updater, platform facts). Besides `resource:action` the caller's organization must be the instance operator
 * (`operator.ts`); any other organization gets a clear refusal, however privileged its owner is.
 */
export function operatorProcedure<R extends Resource>(resource: R, action: Action<R>) {
	return orgProcedure(resource, action).use(({ ctx, next }) => {
		requireOperatorPermission(ctx, `${resource}:${action}` as Permission);
		return next();
	});
}

/**
 * Like `orgProcedure`, but holding any one of `permissions` is enough. For actions that more than one role
 * legitimately performs (deciding a canary rollout: `deployment:rollback` or `service:deploy`).
 */
export function orgProcedureAny(permissions: readonly PermissionTuple[]) {
	return withOrg(base.meta({ anyPerm: permissions }));
}

function withOrg(procedure: typeof base) {
	return procedure.use(({ ctx, next }) => {
		if (!ctx.user || !ctx.org)
			throw new TRPCError({ code: "FORBIDDEN", message: "No active organization" });
		const orgId = ctx.org.orgId;
		return next({
			ctx: {
				...ctx,
				user: ctx.user,
				org: ctx.org,
				repo: scoped(ctx.deps.db, orgId),
				withTx: (fn) => ctx.deps.db.transaction((tx) => fn(tx, scoped(tx, orgId))),
			} satisfies OrgContext,
		});
	});
}

export { audit };
