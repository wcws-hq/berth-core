import type { AnyTRPCRouter } from "@trpc/server";

/**
 * One feature module. `modules/<name>/index.ts` exports `module`, built with `defineModule`;
 * the name is the key under which `router` is mounted on the app router (a contract with the web app).
 */
export type ApiModule = {
	/** Router key, e.g. "service". Must be unique across modules. */
	name: string;
	router: AnyTRPCRouter;
	/** Optional readiness probe for `system.health`. Reject when the module is not healthy. */
	health?: () => Promise<void>;
};

/** Identity helper that keeps the literal `name` and concrete `router` types, so `AppRouter` stays fully typed. */
export function defineModule<const N extends string, R extends AnyTRPCRouter>(m: {
	name: N;
	router: R;
	health?: () => Promise<void>;
}): { name: N; router: R; health?: () => Promise<void> } {
	return m;
}
