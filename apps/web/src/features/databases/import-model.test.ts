import { describe, expect, it } from "vitest";
import {
	EMPTY_IMPORT_FORM,
	formatElapsed,
	sourceProblem,
	toSourceInput,
	wipeConfirmed,
} from "./import-model";

describe("import model", () => {
	it("asks for a URL in URL mode and a host in field mode", () => {
		expect(sourceProblem(EMPTY_IMPORT_FORM)).toMatch(/connection URL/);
		expect(sourceProblem({ ...EMPTY_IMPORT_FORM, url: "postgresql://u:p@h/db" })).toBeNull();
		const fields = { ...EMPTY_IMPORT_FORM, mode: "fields" as const };
		expect(sourceProblem(fields)).toMatch(/host/);
		expect(sourceProblem({ ...fields, host: "h" })).toMatch(/port/);
		expect(sourceProblem({ ...fields, host: "h", port: "99999", engine: "postgres" })).toMatch(
			/1 to 65535/,
		);
		expect(sourceProblem({ ...fields, host: "h", engine: "postgres" })).toMatch(/database/);
		expect(sourceProblem({ ...fields, host: "h", engine: "redis" })).toBeNull();
		expect(sourceProblem({ ...fields, host: "h", port: "5432" })).toBeNull();
	});

	it("builds the API source and leaves empty fields out", () => {
		expect(toSourceInput({ ...EMPTY_IMPORT_FORM, url: " mysql://u:p@h/d " })).toEqual({
			url: "mysql://u:p@h/d",
		});
		expect(
			toSourceInput({
				...EMPTY_IMPORT_FORM,
				mode: "fields",
				host: "h",
				port: "3306",
				engine: "mysql",
				database: "d",
				username: "u",
				password: "p",
				tls: "require",
			}),
		).toEqual({
			host: "h",
			port: 3306,
			engine: "mysql",
			database: "d",
			username: "u",
			password: "p",
			tls: "require",
		});
	});

	it("confirms the wipe only on the exact database name", () => {
		expect(wipeConfirmed("orders", "orders")).toBe(true);
		expect(wipeConfirmed("Orders", "orders")).toBe(false);
		expect(wipeConfirmed("", "orders")).toBe(false);
	});

	it("formats elapsed time", () => {
		expect(formatElapsed(42_000)).toBe("42s");
		expect(formatElapsed(185_000)).toBe("3m 05s");
		expect(formatElapsed(3_720_000)).toBe("1h 02m");
	});
});
