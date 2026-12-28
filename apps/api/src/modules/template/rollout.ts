import type { Database } from "@wcws/db";
import { deployment } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, DEPLOYMENT_TERMINAL, type DeployEngine } from "@wcws/shared";
import { eq } from "drizzle-orm";

const log = getLogger("template.rollout");

export type PlannedService = { id: string; name: string; dependsOn: string[] };

export type QueuedDeployment = {
	serviceId: string;
	name: string;
	/** `waiting`: a dependency has to come up first, the rollout queues it afterwards. */
	state: "queued" | "failed" | "waiting";
	deploymentId: string | null;
	error: string | null;
};

/** Which deployment trigger the queued deployments carry: templates use `template`, stacks use `manual`. */
export type RolloutTrigger = "template" | "manual";

export type RolloutTuning = { pollMs: number; dependencyTimeoutMs: number };

export const DEFAULT_ROLLOUT_TUNING: RolloutTuning = {
	pollMs: 1_000,
	dependencyTimeoutMs: 20 * 60_000,
};

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

const failure = (e: unknown, fallback: string): string => {
	if (e instanceof AppError) return e.message;
	log.error({ err: e }, fallback);
	return fallback;
};

export type Rollout = {
	/** The first level of services (no dependencies), queued before the caller answers; later levels are `waiting`. */
	first: QueuedDeployment[];
	/** What happened to every later level once the rollout handled them; never rejects. */
	rest: Promise<QueuedDeployment[]>;
};

/** `level(s) = 1 + max(level(dependency))`, so one level never depends on itself. Dependencies outside `services` count as met. */
function levelsOf(services: readonly PlannedService[]): PlannedService[][] {
	const byName = new Map(services.map((s) => [s.name, s]));
	const level = new Map<string, number>();
	const visit = (s: PlannedService, trail: Set<string>): number => {
		const known = level.get(s.name);
		if (known !== undefined) return known;
		if (trail.has(s.name)) throw new AppError("BAD_REQUEST", `Circular dependency at ${s.name}`);
		trail.add(s.name);
		let max = 0;
		for (const dep of s.dependsOn) {
			const target = byName.get(dep);
			if (target) max = Math.max(max, visit(target, trail) + 1);
		}
		trail.delete(s.name);
		level.set(s.name, max);
		return max;
	};
	const depth = new Map(services.map((s) => [s, visit(s, new Set())]));
	const deepest = Math.max(-1, ...depth.values());
	return Array.from({ length: deepest + 1 }, (_, n) => services.filter((s) => depth.get(s) === n));
}

async function queueOne(
	engine: DeployEngine,
	userId: string,
	s: PlannedService,
	trigger: RolloutTrigger,
): Promise<QueuedDeployment> {
	try {
		const { deploymentId } = await engine.deploy({
			serviceId: s.id,
			trigger: { type: trigger, userId },
		});
		return { serviceId: s.id, name: s.name, state: "queued", deploymentId, error: null };
	} catch (e) {
		return {
			serviceId: s.id,
			name: s.name,
			state: "failed",
			deploymentId: null,
			error: failure(e, "The deployment could not be queued."),
		};
	}
}

/** True when the deployment ended `succeeded`; false for any other terminal state or a timeout. */
async function waitForSuccess(
	db: Database,
	deploymentId: string,
	tuning: RolloutTuning,
): Promise<boolean> {
	const deadline = Date.now() + tuning.dependencyTimeoutMs;
	for (;;) {
		const row = (
			await db
				.select({ status: deployment.status })
				.from(deployment)
				.where(eq(deployment.id, deploymentId))
				.limit(1)
		)[0];
		if (row && DEPLOYMENT_TERMINAL.some((s) => s === row.status)) return row.status === "succeeded";
		if (Date.now() >= deadline) return false;
		await sleep(tuning.pollMs);
	}
}

/**
 * Deploy a set of services in dependency order. Services that need nothing are queued at once and
 * reported to the caller; every later level is queued only after the services it depends on
 * finished `succeeded` (checked on the `deployment` rows the engine writes). A service whose
 * dependency failed is not deployed. Outcomes of the later levels are returned from `rest`.
 */
export function startRollout(
	db: Database,
	engine: DeployEngine,
	userId: string,
	services: readonly PlannedService[],
	tuning: RolloutTuning = DEFAULT_ROLLOUT_TUNING,
	trigger: RolloutTrigger = "template",
): Promise<Rollout> {
	return (async (): Promise<Rollout> => {
		const levels = levelsOf(services);
		const [head = [], ...tail] = levels;
		const needed = new Set(services.flatMap((s) => s.dependsOn));
		const firstResults = await Promise.all(head.map((s) => queueOne(engine, userId, s, trigger)));
		const first: QueuedDeployment[] = [
			...firstResults,
			...tail.flat().map((s) => ({
				serviceId: s.id,
				name: s.name,
				state: "waiting" as const,
				deploymentId: null,
				error: null,
			})),
		];

		const rest = (async (): Promise<QueuedDeployment[]> => {
			const outcome = new Map<string, boolean>();
			const results: QueuedDeployment[] = [];
			const settle = async (r: QueuedDeployment): Promise<void> => {
				const ok =
					r.state === "queued" && r.deploymentId !== null
						? needed.has(r.name)
							? await waitForSuccess(db, r.deploymentId, tuning)
							: true
						: false;
				outcome.set(r.name, ok);
			};
			try {
				await Promise.all(firstResults.map(settle));
				for (const level of tail) {
					const queued = await Promise.all(
						level.map(async (s): Promise<QueuedDeployment> => {
							const blocked = s.dependsOn.find((d) => outcome.get(d) === false);
							if (blocked) {
								return {
									serviceId: s.id,
									name: s.name,
									state: "failed",
									deploymentId: null,
									error: `Not deployed because ${blocked} did not come up.`,
								};
							}
							return queueOne(engine, userId, s, trigger);
						}),
					);
					results.push(...queued);
					await Promise.all(queued.map(settle));
				}
			} catch (e) {
				log.error({ err: e }, "template rollout stopped unexpectedly");
			}
			return results;
		})();
		return { first, rest };
	})();
}
