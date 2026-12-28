import { AppError } from "@wcws/shared";
import type { Context } from "./context";

/**
 * Sign the user in through Better Auth (so the usual hooks, audit and cookie rules apply) and
 * forward its Set-Cookie headers on the tRPC response.
 */
export async function signInAndForwardCookies(
	ctx: Pick<Context, "deps" | "headers" | "resHeaders">,
	email: string,
	password: string,
): Promise<void> {
	const res = await ctx.deps.auth.api.signInEmail({
		body: { email, password },
		headers: ctx.headers,
		asResponse: true,
	});
	if (!res.ok) throw new AppError("INTERNAL", "Could not start a session", { status: res.status });
	for (const cookie of res.headers.getSetCookie()) ctx.resHeaders.append("set-cookie", cookie);
}
