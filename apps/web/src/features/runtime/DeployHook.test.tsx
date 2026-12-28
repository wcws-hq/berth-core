import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";

const api = vi.hoisted(() => ({
	info: vi.fn(),
	regenerate: vi.fn(),
	remove: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	apiError: (e: unknown) => ({ message: e instanceof Error ? e.message : "failed" }),
	useTRPC: () => ({
		service: {
			deployHookInfo: {
				pathFilter: () => ({ queryKey: [["service", "deployHookInfo"]] }),
				queryOptions: (input: { id: string }) => ({
					queryKey: [["service", "deployHookInfo"], input],
					queryFn: () => api.info(input),
				}),
			},
			regenerateDeployHook: { mutationOptions: () => ({ mutationFn: api.regenerate }) },
			removeDeployHook: { mutationOptions: () => ({ mutationFn: api.remove }) },
		},
	}),
}));

vi.mock("@/ui/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { DeployHook } from "./DeployHook";

const URL_ONCE =
	"https://berth.example.com/hooks/deploy/svc_1/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP";

const show = () =>
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<TooltipProvider>
				<DeployHook serviceId="svc_1" />
			</TooltipProvider>
		</QueryClientProvider>,
	);

beforeEach(() => {
	api.info.mockReset();
	api.regenerate.mockReset();
	api.remove.mockReset();
});

describe("DeployHook", () => {
	it("offers to create a hook when there is none, and reveals the URL once", async () => {
		api.info.mockResolvedValue({ exists: false, createdAt: null });
		api.regenerate.mockResolvedValue({ url: URL_ONCE, createdAt: "2026-01-01T00:00:00Z" });
		show();
		fireEvent.click(await screen.findByRole("button", { name: "Create deploy hook" }));
		await waitFor(() => expect(screen.getByText(URL_ONCE)).toBeTruthy());
		expect(screen.getByText(/not shown again/)).toBeTruthy();
		expect(screen.getByText(`curl -X POST "${URL_ONCE}"`)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy hook URL" })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Hide" }));
		expect(screen.queryByText(URL_ONCE)).toBeNull();
	});

	it("shows only that a hook exists, never a URL, and asks before regenerating", async () => {
		api.info.mockResolvedValue({ exists: true, createdAt: "2026-01-01T00:00:00Z" });
		api.regenerate.mockResolvedValue({ url: URL_ONCE, createdAt: "2026-01-02T00:00:00Z" });
		show();
		fireEvent.click(await screen.findByRole("button", { name: "Regenerate" }));
		expect(screen.getByText("Regenerate the deploy hook?")).toBeTruthy();
		expect(api.regenerate).not.toHaveBeenCalled();
		expect(screen.queryByText(/\/hooks\/deploy\//)).toBeNull();
		fireEvent.click(screen.getAllByRole("button", { name: "Regenerate" }).at(-1) as HTMLElement);
		await waitFor(() => expect(api.regenerate).toHaveBeenCalled());
		await waitFor(() => expect(screen.getByText(URL_ONCE)).toBeTruthy());
	});

	it("removes the hook only after confirmation", async () => {
		api.info.mockResolvedValue({ exists: true, createdAt: "2026-01-01T00:00:00Z" });
		api.remove.mockResolvedValue({ removed: true });
		show();
		fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
		expect(api.remove).not.toHaveBeenCalled();
		fireEvent.click(await screen.findByRole("button", { name: "Remove hook" }));
		await waitFor(() => expect(api.remove).toHaveBeenCalled());
	});
});
