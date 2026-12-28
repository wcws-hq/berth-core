import { TRPCError } from "@trpc/server";
import { AppError } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { INTERNAL_MESSAGE, toTrpcError } from "./errors";

describe("toTrpcError", () => {
	it("maps AppError codes and keeps the safe message but not the details", () => {
		const mapped = toTrpcError(
			new TRPCError({
				code: "INTERNAL_SERVER_ERROR",
				cause: new AppError("POLICY_VIOLATION", "Replicas exceeded", { secret: "x" }),
			}),
		);
		expect(mapped.code).toBe("UNPROCESSABLE_CONTENT");
		expect(mapped.message).toBe("Replicas exceeded");
		expect(JSON.stringify({ message: mapped.message })).not.toContain("secret");
	});

	it("replaces unknown failures with a generic message", () => {
		const mapped = toTrpcError(
			new TRPCError({
				code: "INTERNAL_SERVER_ERROR",
				message: 'relation "x" does not exist',
				cause: new Error("select * from secret"),
			}),
		);
		expect(mapped.code).toBe("INTERNAL_SERVER_ERROR");
		expect(mapped.message).toBe(INTERNAL_MESSAGE);
		expect(mapped.cause).toBeUndefined();
	});

	it("translates Postgres constraint errors found anywhere in the cause chain", () => {
		const pg = Object.assign(new Error("duplicate key value violates unique constraint"), {
			code: "23505",
		});
		const wrapped = new Error("Failed query: insert into ...", { cause: pg });
		const mapped = toTrpcError(new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: wrapped }));
		expect(mapped.code).toBe("CONFLICT");
		expect(mapped.message).not.toMatch(/insert|duplicate key/);
	});

	it("passes through deliberate client errors", () => {
		const e = new TRPCError({ code: "UNAUTHORIZED", message: "Sign in required" });
		expect(toTrpcError(e)).toBe(e);
	});
});
