import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { createTRPCClient, TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import type { AppRouter } from "@wcws/api/router";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { TRPCProvider } from "@/lib/trpc";
import { TooltipProvider } from "@/ui/tooltip";

/** Answers one procedure, keyed by its dotted path (`registry.create`). Rejections become TRPCClientErrors. */
export type Handler = (input: unknown) => unknown;

interface ApiCall {
	path: string;
	input: unknown;
}

/**
 * Renders a component against an in-memory API: a terminating tRPC link answers from `handlers`, so
 * forms, mutations and query wiring run for real without a network. `me.get` grants `permissions`.
 */
export function renderWithApi(
	ui: ReactElement,
	handlers: Record<string, Handler>,
	permissions: readonly string[] = [],
	route = "/",
) {
	const calls: ApiCall[] = [];
	const all: Record<string, Handler> = {
		"me.get": () => ({ permissions }),
		...handlers,
	};
	const link: TRPCLink<AppRouter> =
		() =>
		({ op }) =>
			observable((observer) => {
				calls.push({ path: op.path, input: op.input });
				Promise.resolve()
					.then(() => {
						const handler = all[op.path];
						if (!handler) throw new Error(`No test handler for ${op.path}`);
						return handler(op.input);
					})
					.then((data) => {
						observer.next({ result: { data } });
						observer.complete();
					})
					.catch((e: unknown) => {
						observer.error(TRPCClientError.from(e instanceof Error ? e : new Error(String(e))));
					});
			});
	const client = createTRPCClient<AppRouter>({ links: [link] });
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const view = render(
		<QueryClientProvider client={queryClient}>
			<TRPCProvider trpcClient={client} queryClient={queryClient}>
				<TooltipProvider>
					<MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>
				</TooltipProvider>
			</TRPCProvider>
		</QueryClientProvider>,
	);
	return { ...view, calls, callsTo: (path: string) => calls.filter((c) => c.path === path) };
}
