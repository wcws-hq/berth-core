import { AppError } from "@wcws/shared";
import { and, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

export const MAX_PAGE = 200;

export const PageInput = z.object({
	limit: z.number().int().min(1).max(MAX_PAGE).default(50),
	cursor: z.string().max(512).optional(),
});
export type PageInput = z.infer<typeof PageInput>;

export type Page<T> = { items: T[]; nextCursor: string | null };

/** Opaque cursor for keyset pagination on (sort value, id). */
export function encodeCursor(sort: Date | number | string, id: string | number): string {
	const value = sort instanceof Date ? sort.toISOString() : String(sort);
	return Buffer.from(JSON.stringify([value, id])).toString("base64url");
}

export function decodeCursor(cursor: string): { sort: string; id: string } {
	try {
		const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
		if (
			Array.isArray(parsed) &&
			typeof parsed[0] === "string" &&
			["string", "number"].includes(typeof parsed[1])
		) {
			return { sort: parsed[0], id: String(parsed[1]) };
		}
	} catch {
		// fall through to the uniform error
	}
	throw new AppError("BAD_REQUEST", "Invalid pagination cursor");
}

/**
 * `WHERE (sortCol, idCol) < (cursor)` for newest-first listings ordered by `sortCol desc, idCol desc`.
 * Returns undefined when there is no cursor.
 */
export function keysetBefore(
	sortCol: PgColumn,
	idCol: PgColumn,
	cursor: string | undefined,
): SQL | undefined {
	if (!cursor) return undefined;
	const { sort, id } = decodeCursor(cursor);
	return and(sql`(${sortCol}, ${idCol}) < (${sort}::timestamptz, ${id})`);
}

/** Turn `limit + 1` fetched rows into a page. */
export function toPage<T>(rows: T[], limit: number, cursorOf: (row: T) => string): Page<T> {
	const items = rows.slice(0, limit);
	const last = items[items.length - 1];
	return { items, nextCursor: rows.length > limit && last ? cursorOf(last) : null };
}
