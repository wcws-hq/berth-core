import { authClient } from "./client";

export type AuthStatus = "loading" | "authenticated" | "unauthenticated" | "error";

/** Collapses Better Auth's `useSession` shape into one explicit status. */
export function useAuthSession() {
	const { data, isPending, error, refetch } = authClient.useSession();
	const status: AuthStatus = isPending
		? "loading"
		: data?.user
			? "authenticated"
			: error
				? "error"
				: "unauthenticated";
	return { status, session: data ?? null, user: data?.user ?? null, error, refetch };
}
