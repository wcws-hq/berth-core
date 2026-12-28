import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Parse a dotenv-style file (KEY=VALUE lines, `#` comments). Missing file gives an empty record. */
export function readDotEnv(path: string): Record<string, string> {
	if (!existsSync(path)) return {};
	const out: Record<string, string> = {};
	for (const raw of readFileSync(path, "utf8").split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq < 1) continue;
		const value = line.slice(eq + 1).trim();
		out[line.slice(0, eq).trim()] = value.replace(/^(["'])(.*)\1$/, "$2");
	}
	return out;
}

/**
 * `WCWS_DATA_DIR`, else `<repo root>/data` (found by walking up to `pnpm-workspace.yaml`, so the
 * result does not depend on which package directory a script runs from), else `./data`.
 */
export function resolveDataDir(
	env: Record<string, string | undefined>,
	cwd = process.cwd(),
): string {
	if (env.WCWS_DATA_DIR) return resolve(cwd, env.WCWS_DATA_DIR);
	for (let dir = resolve(cwd); ; dir = dirname(dir)) {
		if (existsSync(join(dir, "pnpm-workspace.yaml"))) return join(dir, "data");
		if (dirname(dir) === dir) return resolve(cwd, "data");
	}
}

/** `DATABASE_URL` from the environment, falling back to `<dataDir>/.env` written by scripts/db-up.sh. */
export function resolveDatabaseUrl(
	env: Record<string, string | undefined>,
	dataDir: string,
): string | undefined {
	return env.DATABASE_URL || readDotEnv(join(dataDir, ".env")).DATABASE_URL || undefined;
}
