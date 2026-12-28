import type { DatabaseEngine } from "./spec";

/**
 * The least memory a database of each engine runs well in. Every size preset (Small is 512 MiB) is raised to this
 * for the engines below, because a container that hits its memory limit is killed by the kernel: MySQL 8.4 uses about
 * 430 to 500 MiB with its defaults before it serves a single query, and MongoDB's storage engine sizes its cache from the
 * memory it is given. Postgres, MariaDB and Redis are comfortable at the preset.
 */
export const DATABASE_MIN_MEMORY_MIB: Partial<Record<DatabaseEngine, number>> = {
	mysql: 1024,
	mongo: 1024,
};

/** The memory a database gets: the size preset, but never below what its engine needs. */
export function databaseMemoryMiB(engine: DatabaseEngine, presetMiB: number): number {
	return Math.max(presetMiB, DATABASE_MIN_MEMORY_MIB[engine] ?? 0);
}
