import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";

const GROUP_OR_OTHER = 0o077;
const WORLD_WRITABLE = 0o002;

const modeOf = (mode: number): string => (mode & 0o777).toString(8).padStart(3, "0");

/**
 * Permission problems in the data directory that put key material at risk. The master key file and
 * the session secret must be private to the service user, and nobody else may write into the data
 * directory (a planted file there is read as configuration, keys or uploads). Missing paths are not
 * a problem: they are created with the right mode on first use. Always empty on Windows, which has
 * no POSIX modes.
 */
export function dataPermissionProblems(
	config: { dataDir: string; paths: Pick<Config["paths"], "keys"> },
	platform: NodeJS.Platform = process.platform,
): string[] {
	if (platform === "win32") return [];
	const problems: string[] = [];
	const check = (path: string, forbidden: number, advice: string) => {
		if (!existsSync(path)) return;
		const mode = statSync(path).mode;
		if ((mode & forbidden) !== 0) problems.push(`${path} has mode ${modeOf(mode)}; ${advice}`);
	};
	check(config.dataDir, WORLD_WRITABLE, `run chmod o-w ${config.dataDir}`);
	check(config.paths.keys, GROUP_OR_OTHER, `run chmod 700 ${config.paths.keys}`);
	for (const file of ["master.keys.json", "auth.secret"]) {
		const path = join(config.paths.keys, file);
		check(path, GROUP_OR_OTHER, `run chmod 600 ${path}`);
	}
	return problems;
}
