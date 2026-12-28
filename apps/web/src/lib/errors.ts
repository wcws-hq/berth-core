/** Best-effort human message from whatever a failed call throws or returns. */
export function errorMessage(error: unknown, fallback = "Something went wrong."): string {
	if (typeof error === "string" && error.trim()) return error;
	if (error && typeof error === "object") {
		const message = (error as { message?: unknown }).message;
		if (typeof message === "string" && message.trim()) return message;
	}
	return fallback;
}
