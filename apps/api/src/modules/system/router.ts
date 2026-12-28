import { pingDb } from "@wcws/db";
import { VERSION } from "@wcws/shared";
import { probe } from "../../health";
import { authedProcedure, publicProcedure, router } from "../../trpc";

const startedAt = Date.now();
const PROBE_TIMEOUT_MS = 3000;

export const systemRouter = router({
	version: publicProcedure.query(() => ({ name: "wcws-control", version: VERSION })),

	/** Database plus every mounted module that declares a `health` probe. */
	health: authedProcedure.query(async ({ ctx }) => {
		const database = await probe(() => pingDb(ctx.deps.handle), PROBE_TIMEOUT_MS);
		const modules = await Promise.all(
			ctx.deps.modules.map(async (m) => ({
				name: m.name,
				...(m.health ? await probe(m.health, PROBE_TIMEOUT_MS) : { ok: true }),
			})),
		);
		const loops = ctx.deps.readiness.evaluate();
		return {
			ok: database.ok && modules.every((m) => m.ok) && loops.failing.length === 0,
			database,
			modules,
			loops: loops.failing,
			uptimeSec: Math.round((Date.now() - startedAt) / 1000),
			version: VERSION,
		};
	}),
});
