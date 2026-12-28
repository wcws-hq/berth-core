import type { DatabaseEngine, DatabaseLinkPart } from "@wcws/shared";
import { type DatabaseLinkRow, newRid } from "./spec-form";

export const LINK_PART_OPTIONS: readonly { value: DatabaseLinkPart; label: string }[] = [
	{ value: "url", label: "Connection URL" },
	{ value: "host", label: "Host" },
	{ value: "port", label: "Port" },
	{ value: "username", label: "Username" },
	{ value: "password", label: "Password" },
	{ value: "database", label: "Database name" },
];

/** The variable most client libraries read for each engine, used to pre-fill a new link. */
export function defaultLinkEnv(engine: DatabaseEngine | null | undefined): string {
	switch (engine) {
		case "mongo":
			return "MONGODB_URI";
		case "redis":
			return "REDIS_URL";
		case "postgres":
		case "mysql":
		case "mariadb":
			return "DATABASE_URL";
		default:
			return "";
	}
}

/** A new link row for a chosen database; the variable name is pre-filled unless `taken` already uses it. */
export function newLinkRow(
	database: { name: string; engine: DatabaseEngine | null },
	taken: ReadonlySet<string>,
): DatabaseLinkRow {
	const suggested = defaultLinkEnv(database.engine);
	return {
		rid: newRid(),
		env: suggested !== "" && !taken.has(suggested) ? suggested : "",
		service: database.name,
		part: "url",
	};
}
