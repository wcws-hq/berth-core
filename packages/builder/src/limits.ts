import { totalmem } from "node:os";
import { AppError } from "@wcws/shared";

const MIB = 1024 * 1024;

export type BuildLimits = {
	/** Wall clock for the git fetch, independent of the overall build timeout. */
	gitTimeoutMs: number;
	/** Applies to the fetched repository on disk and to the build context. */
	maxRepoBytes: number;
	maxContextFiles: number;
	buildMemoryBytes: number;
	buildCpus: number;
	pidsLimit: number;
	/** Total build log volume forwarded to onLog before further lines are dropped. */
	maxLogBytes: number;
	maxLogLineChars: number;
};

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number): number {
	const raw = env[key];
	if (raw === undefined || raw === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < min) {
		throw new AppError("BAD_REQUEST", `${key} must be an integer >= ${min}`);
	}
	return n;
}

/**
 * The default memory a build container may use: 40 percent of the server's RAM, never below 2 GiB and never above 6 GiB.
 * A fixed 2 GiB was too small for a current Next.js build, which the kernel then killed with SIGKILL partway through
 * `next build`; the 6 GiB ceiling keeps one build from taking a large server and the 2 GiB floor keeps small ones as before.
 */
export function defaultBuildMemoryMiB(hostMemBytes: number): number {
	const hostMiB = Math.floor(hostMemBytes / MIB);
	return Math.min(6144, Math.max(2048, Math.floor(hostMiB * 0.4)));
}

/** Defaults are conservative; operators on small nodes can lower them with the WCWS_BUILD_* variables. */
export function loadLimits(env: NodeJS.ProcessEnv, hostMemBytes: number = totalmem()): BuildLimits {
	return {
		gitTimeoutMs: 5 * 60_000,
		maxRepoBytes: envInt(env, "WCWS_BUILD_MAX_REPO_MIB", 1024, 1) * MIB,
		maxContextFiles: 200_000,
		buildMemoryBytes:
			envInt(env, "WCWS_BUILD_MEMORY_MIB", defaultBuildMemoryMiB(hostMemBytes), 64) * MIB,
		buildCpus: envInt(env, "WCWS_BUILD_CPUS", 2, 1),
		pidsLimit: 1024,
		maxLogBytes: 32 * MIB,
		maxLogLineChars: 4000,
	};
}

let cached: BuildLimits | undefined;

export function getLimits(): BuildLimits {
	cached ??= loadLimits(process.env);
	return cached;
}
