import { TRPCError } from "@trpc/server";
import { getLogger } from "@wcws/logger";
import { AppError, type ErrorCode } from "@wcws/shared";
import { z } from "zod";

const log = getLogger("api");

type TrpcCode = ConstructorParameters<typeof TRPCError>[0]["code"];

const CODE_MAP: Record<ErrorCode, TrpcCode> = {
	BAD_REQUEST: "BAD_REQUEST",
	UNAUTHENTICATED: "UNAUTHORIZED",
	FORBIDDEN: "FORBIDDEN",
	NOT_FOUND: "NOT_FOUND",
	CONFLICT: "CONFLICT",
	POLICY_VIOLATION: "UNPROCESSABLE_CONTENT",
	RATE_LIMITED: "TOO_MANY_REQUESTS",
	INTERNAL: "INTERNAL_SERVER_ERROR",
	AGENT_OFFLINE: "SERVICE_UNAVAILABLE",
	AGENT_TIMEOUT: "GATEWAY_TIMEOUT",
	RUNTIME_ERROR: "BAD_GATEWAY",
};

export const INTERNAL_MESSAGE = "Internal server error";

/** Walk `cause` looking for a Postgres error code (drizzle wraps driver errors). */
export function pgCode(error: unknown): string | undefined {
	for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
		const code = (e as { code?: unknown }).code;
		if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
	}
	return undefined;
}

/**
 * Normalise anything thrown inside a procedure into a TRPCError that is safe to send to a client.
 * Details (stack, SQL, AppError.details) are logged here and never serialised.
 */
export function toTrpcError(error: unknown): TRPCError {
	const original = error instanceof TRPCError ? error : undefined;
	const cause = original ? original.cause : error;

	if (cause instanceof AppError) {
		(cause.httpStatus >= 500 ? log.error : log.warn)(
			{ code: cause.code, details: cause.details },
			cause.message,
		);
		return new TRPCError({ code: CODE_MAP[cause.code], message: cause.message, cause });
	}
	if (original && original.code !== "INTERNAL_SERVER_ERROR") return original;

	switch (pgCode(cause)) {
		case "23505":
			return new TRPCError({
				code: "CONFLICT",
				message: "A resource with these values already exists",
			});
		case "23503":
			return new TRPCError({
				code: "CONFLICT",
				message: "The resource is referenced by, or refers to, something that does not exist",
			});
		case "23514":
			return new TRPCError({ code: "BAD_REQUEST", message: "A value is out of range" });
		default:
			break;
	}
	log.error({ err: cause ?? error }, "unhandled error in procedure");
	return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: INTERNAL_MESSAGE });
}

export type ErrorShapeData = { appCode?: ErrorCode; issues?: { path: string; message: string }[] };

export function errorData(error: TRPCError): ErrorShapeData {
	const out: ErrorShapeData = {};
	if (error.cause instanceof AppError) out.appCode = error.cause.code;
	if (error.cause instanceof z.ZodError) {
		out.issues = error.cause.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
	}
	return out;
}
