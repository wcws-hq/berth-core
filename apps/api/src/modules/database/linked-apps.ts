import { environment, service } from "@wcws/db";
import { asc, eq, sql } from "drizzle-orm";
import type { OrgContext } from "../../trpc";
import { loadDatabase } from "./service";

/** Most apps listed; a database with more links than this is not a case the shortcut is for. */
const MAX_LINKED_APPS = 100;

export type LinkedApp = { id: string; name: string; projectId: string };

/**
 * Apps of the same environment that have a database link to this database. The lookup is by spec, scoped to the
 * environment: a link names a database of its own environment, so another environment never matches.
 */
export async function linkedApps(ctx: OrgContext, id: string): Promise<LinkedApp[]> {
	const row = await loadDatabase(ctx, id);
	return ctx.deps.db
		.select({ id: service.id, name: service.name, projectId: environment.projectId })
		.from(service)
		.innerJoin(environment, eq(environment.id, service.environmentId))
		.where(
			ctx.repo.where(
				service,
				eq(service.environmentId, row.environmentId),
				eq(service.kind, "app"),
				sql`jsonb_path_exists(${service.spec}, '$.databaseLinks[*] ? (@.service == $name)', ${JSON.stringify({ name: row.name })}::jsonb)`,
			),
		)
		.orderBy(asc(service.name))
		.limit(MAX_LINKED_APPS);
}
