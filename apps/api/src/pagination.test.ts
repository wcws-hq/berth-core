import { AppError } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, MAX_PAGE, PageInput, toPage } from "./pagination";

describe("pagination", () => {
	it("round-trips a cursor and rejects garbage with a BAD_REQUEST", () => {
		const date = new Date("2026-01-02T03:04:05.678Z");
		expect(decodeCursor(encodeCursor(date, "svc_1"))).toEqual({
			sort: date.toISOString(),
			id: "svc_1",
		});
		expect(() => decodeCursor("not-a-cursor")).toThrow(AppError);
		expect(() => decodeCursor(Buffer.from('{"a":1}').toString("base64url"))).toThrow(AppError);
	});

	it("caps the page size at 200 and defaults to 50", () => {
		expect(PageInput.parse({}).limit).toBe(50);
		expect(PageInput.safeParse({ limit: MAX_PAGE }).success).toBe(true);
		expect(PageInput.safeParse({ limit: MAX_PAGE + 1 }).success).toBe(false);
		expect(PageInput.safeParse({ limit: 0 }).success).toBe(false);
	});

	it("emits a next cursor only when more rows exist", () => {
		const rows = [1, 2, 3];
		expect(toPage(rows, 2, (r) => `c${r}`)).toEqual({ items: [1, 2], nextCursor: "c2" });
		expect(toPage(rows, 3, (r) => `c${r}`)).toEqual({ items: [1, 2, 3], nextCursor: null });
	});
});
