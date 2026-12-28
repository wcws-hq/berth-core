import { AppError } from "@wcws/shared";

/** Date to ISO string for JSON output (the API uses plain JSON, no date transformer). */
export const iso = (d: Date): string => d.toISOString();

/** Narrow a possibly-missing row, with a uniform 404 that never reveals whether it exists elsewhere. */
export function found<T>(row: T | undefined | null, what: string): T {
	if (row === undefined || row === null) throw new AppError("NOT_FOUND", `${what} not found`);
	return row;
}

/** Best-effort slug from a display name; callers fall back to a default when it comes out empty. */
export function slugFromName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/, "");
}
