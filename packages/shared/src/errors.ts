export const ERROR_CODES = {
	BAD_REQUEST: 400,
	UNAUTHENTICATED: 401,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	CONFLICT: 409,
	POLICY_VIOLATION: 422,
	RATE_LIMITED: 429,
	INTERNAL: 500,
	AGENT_OFFLINE: 503,
	AGENT_TIMEOUT: 504,
	RUNTIME_ERROR: 502,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

/**
 * Error with a message that is safe to show to end users. `details` is for
 * server logs only and must never be serialised to clients.
 */
export class AppError extends Error {
	readonly code: ErrorCode;
	readonly details?: Record<string, unknown>;

	constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
		super(message);
		this.name = "AppError";
		this.code = code;
		this.details = details;
	}

	get httpStatus(): number {
		return ERROR_CODES[this.code];
	}
}

export function isAppError(e: unknown): e is AppError {
	return e instanceof AppError;
}
