import { QueryClient } from "@tanstack/react-query";
import {
	createTRPCClient,
	httpBatchLink,
	httpLink,
	httpSubscriptionLink,
	splitLink,
	TRPCClientError,
} from "@trpc/client";
import { createTRPCContext } from "@trpc/tanstack-react-query";
import type { AppRouter } from "@wcws/api/router";

export const { TRPCProvider, useTRPC, useTRPCClient } = createTRPCContext<AppRouter>();

const NO_RETRY = new Set(["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND", "BAD_REQUEST", "CONFLICT"]);

/** Error codes that retrying cannot fix; everything else gets two quick retries. */
function isTerminalError(error: unknown): boolean {
	return error instanceof TRPCClientError && NO_RETRY.has(error.data?.code ?? "");
}

export function makeQueryClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 15_000,
				refetchOnWindowFocus: false,
				retry: (failureCount, error) => !isTerminalError(error) && failureCount < 2,
			},
			mutations: { retry: false },
		},
	});
}

const sameOriginFetch: typeof fetch = (input, init) =>
	fetch(input, { ...init, credentials: "same-origin" });

/**
 * Same-origin client: the session cookie is httpOnly + SameSite=Strict, so there is no token
 * handling in the browser. Subscriptions use SSE through the same endpoint. The public branding
 * query goes out on its own request: the API only marks a response cacheable when nothing else
 * shares it, so a batch would defeat the cache.
 */
export const trpcClient = createTRPCClient<AppRouter>({
	links: [
		splitLink({
			condition: (op) => op.type === "subscription",
			true: httpSubscriptionLink({ url: "/api/trpc" }),
			false: splitLink({
				condition: (op) => op.path === "branding.get",
				true: httpLink({ url: "/api/trpc", fetch: sameOriginFetch }),
				false: httpBatchLink({ url: "/api/trpc", fetch: sameOriginFetch }),
			}),
		}),
	],
});

export type ApiErrorInfo = {
	/** AppError code from the API (for example POLICY_VIOLATION), when present. */
	code: string | undefined;
	message: string;
	issues: { path: string; message: string }[];
};

/** Normalise whatever a tRPC call threw into something forms can render. */
export function apiError(error: unknown): ApiErrorInfo {
	if (error instanceof TRPCClientError) {
		const data = error.data as
			| { appCode?: string; issues?: { path: (string | number)[] | string; message: string }[] }
			| undefined;
		return {
			code: data?.appCode,
			message: error.message,
			issues: (data?.issues ?? []).map((i) => ({
				path: Array.isArray(i.path) ? i.path.join(".") : String(i.path),
				message: i.message,
			})),
		};
	}
	return {
		code: undefined,
		message: error instanceof Error ? error.message : "Something went wrong.",
		issues: [],
	};
}
