import { and, eq, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { DbOrTx } from "./client";

/** Any table that carries an `organization_id` column. */
export type OrgTable = PgTable & { organizationId: PgColumn };

type Cond = SQL | undefined;

export type QueryOptions = {
	where?: Cond[];
	orderBy?: (SQL | PgColumn)[];
	limit?: number;
};

/**
 * Repository bound to one organization. Every read, update and delete is AND-ed with
 * `organization_id = <org>`, and inserts always stamp the bound organization, so a call site
 * cannot forget (or forge) the tenant filter. Use this for every org-owned table.
 */
export type ScopedRepo = {
	readonly organizationId: string;
	/** `organization_id = org AND ...conds`, for composing custom queries. */
	where(table: OrgTable, ...conds: Cond[]): SQL;
	select<T extends OrgTable>(table: T, ...conds: Cond[]): Promise<T["$inferSelect"][]>;
	/** Filtered, ordered, limited read; the organization filter is always applied. */
	query<T extends OrgTable>(table: T, opts: QueryOptions): Promise<T["$inferSelect"][]>;
	selectOne<T extends OrgTable>(table: T, ...conds: Cond[]): Promise<T["$inferSelect"] | undefined>;
	insert<T extends OrgTable>(
		table: T,
		values: Omit<T["$inferInsert"], "organizationId">,
	): Promise<T["$inferSelect"]>;
	update<T extends OrgTable>(
		table: T,
		set: Partial<Omit<T["$inferInsert"], "organizationId" | "id">>,
		...conds: Cond[]
	): Promise<T["$inferSelect"][]>;
	remove<T extends OrgTable>(table: T, ...conds: Cond[]): Promise<T["$inferSelect"][]>;
};

type AnyRow = Record<string, unknown>;

/*
 * Drizzle's generic table types do not compose through a helper, so the implementation works on
 * the structural `OrgTable` and the public `ScopedRepo` type restores per-table row types.
 */
export function scoped(db: DbOrTx, organizationId: string): ScopedRepo {
	if (!organizationId) throw new Error("scoped(): organizationId is required");
	const where = (table: OrgTable, ...conds: Cond[]): SQL => {
		const clause = and(eq(table.organizationId, organizationId), ...conds);
		if (!clause) throw new Error("scoped(): empty where clause");
		return clause;
	};
	const impl = {
		organizationId,
		where,
		select: (table: OrgTable, ...conds: Cond[]): Promise<AnyRow[]> =>
			db
				.select()
				.from(table)
				.where(where(table, ...conds)) as unknown as Promise<AnyRow[]>,
		query(table: OrgTable, opts: QueryOptions): Promise<AnyRow[]> {
			const base = db
				.select()
				.from(table)
				.where(where(table, ...(opts.where ?? [])))
				.orderBy(...(opts.orderBy ?? []));
			return (opts.limit === undefined ? base : base.limit(opts.limit)) as unknown as Promise<
				AnyRow[]
			>;
		},
		async selectOne(table: OrgTable, ...conds: Cond[]): Promise<AnyRow | undefined> {
			const rows = (await db
				.select()
				.from(table)
				.where(where(table, ...conds))
				.limit(1)) as AnyRow[];
			return rows[0];
		},
		async insert(table: OrgTable, values: AnyRow): Promise<AnyRow> {
			const rows = (await db
				.insert(table)
				.values({ ...values, organizationId } as never)
				.returning()) as AnyRow[];
			const row = rows[0];
			if (!row) throw new Error("insert returned no row");
			return row;
		},
		update: (table: OrgTable, set: AnyRow, ...conds: Cond[]): Promise<AnyRow[]> =>
			db
				.update(table)
				.set(set as never)
				.where(where(table, ...conds))
				.returning() as unknown as Promise<AnyRow[]>,
		remove: (table: OrgTable, ...conds: Cond[]): Promise<AnyRow[]> =>
			db
				.delete(table)
				.where(where(table, ...conds))
				.returning() as unknown as Promise<AnyRow[]>,
	};
	return impl as unknown as ScopedRepo;
}
