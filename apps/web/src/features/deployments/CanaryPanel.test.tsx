import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	canary: vi.fn(),
	promote: vi.fn(),
	abort: vi.fn(),
	permissions: new Set<string>(),
}));

vi.mock("@/lib/trpc", () => ({
	apiError: (e: unknown) => ({ message: e instanceof Error ? e.message : "failed" }),
	useTRPC: () => ({
		deployment: {
			pathFilter: () => ({ queryKey: [["deployment"]] }),
			canary: {
				queryOptions: (input: { id: string }) => ({
					queryKey: [["deployment", "canary"], input],
					queryFn: () => api.canary(input),
				}),
			},
			promoteCanary: { mutationOptions: () => ({ mutationFn: api.promote }) },
			abortCanary: { mutationOptions: () => ({ mutationFn: api.abort }) },
		},
	}),
}));

vi.mock("@/features/org/use-me", () => ({
	useCan: () => (permission: string) => api.permissions.has(permission),
}));

import { CanaryPanel } from "./CanaryPanel";

const side = (requests: number, errorRatePct: number | null, p95Ms: number | null) => ({
	requests,
	errors: 0,
	errorRatePct,
	p95Ms,
});

const state = (over: Record<string, unknown> = {}) => ({
	phase: "observing",
	slo: { steps: [10, 50], observeSec: 300, minRequests: 20, maxErrorRatePct: 2, maxP95Ms: 800 },
	canaryRevisionId: "rev_2",
	stepIndex: 0,
	weight: 10,
	stepStartedAt: "2026-01-01T00:00:00.000Z",
	extensions: 1,
	request: null,
	requestedBy: null,
	evaluations: [
		{
			step: 0,
			weight: 0,
			startedAt: "2026-01-01T00:00:00.000Z",
			endedAt: "2026-01-01T00:05:00.000Z",
			canary: side(40, 0.5, 120),
			stable: side(400, 0.1, 100),
			verdict: "pass",
			reason: "Within limits",
		},
	],
	outcome: null,
	...over,
});

const active = () => ({
	state: state(),
	active: true,
	live: {
		canary: side(12, 1, 300),
		stable: side(120, 0.2, 100),
		verdict: "insufficient",
		reasons: [],
	},
	secondsLeft: 80,
});

function renderPanel() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<CanaryPanel deploymentId="dep_1" />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	api.canary.mockReset();
	api.promote.mockReset();
	api.abort.mockReset();
	api.permissions = new Set();
});

describe("CanaryPanel", () => {
	it("shows the step, traffic share, countdown, live numbers and verdict history", async () => {
		api.canary.mockResolvedValue(active());
		renderPanel();
		expect(await screen.findByText(/Step 1 of 2: the canary has 10% of the traffic/)).toBeTruthy();
		expect(screen.getByText(/Next decision in 1m 20s/)).toBeTruthy();
		expect(screen.getByText(/observed longer 1x/)).toBeTruthy();
		expect(screen.getByText("limit 2%")).toBeTruthy();
		expect(screen.getByText("limit 800 ms")).toBeTruthy();
		expect(
			screen.getByText(/Requests in this step: 12 canary \(needs 20\), 120 stable/),
		).toBeTruthy();
		const history = screen.getByRole("table", { name: "Verdict history" });
		expect(within(history).getByText("0.5% / 0.1%")).toBeTruthy();
	});

	it("hides the decision buttons without a permission to decide", async () => {
		api.canary.mockResolvedValue(active());
		renderPanel();
		await screen.findByText(/Step 1 of 2/);
		expect(screen.queryByRole("button", { name: "Promote now" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Roll back" })).toBeNull();
	});

	it("lets service:deploy promote after a confirmation", async () => {
		api.permissions = new Set(["service:deploy"]);
		api.canary.mockResolvedValue(active());
		api.promote.mockResolvedValue({});
		const user = userEvent.setup();
		renderPanel();
		await user.click(await screen.findByRole("button", { name: "Promote now" }));
		expect(api.promote).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Promote now" }));
		await waitFor(() =>
			expect(api.promote).toHaveBeenCalledWith({ id: "dep_1" }, expect.anything()),
		);
	});

	it("lets deployment:rollback roll back", async () => {
		api.permissions = new Set(["deployment:rollback"]);
		api.canary.mockResolvedValue(active());
		api.abort.mockResolvedValue({});
		const user = userEvent.setup();
		renderPanel();
		await user.click(await screen.findByRole("button", { name: "Roll back" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Roll back" }));
		await waitFor(() => expect(api.abort).toHaveBeenCalledWith({ id: "dep_1" }, expect.anything()));
	});

	it("shows the outcome and no controls once the rollout ended", async () => {
		api.permissions = new Set(["service:deploy"]);
		api.canary.mockResolvedValue({
			state: state({ phase: "aborted", outcome: "Rolled back: error rate 4% is over 2%." }),
			active: false,
			live: null,
			secondsLeft: null,
		});
		renderPanel();
		expect(await screen.findByText("Rolled back: error rate 4% is over 2%.")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Promote now" })).toBeNull();
		expect(screen.queryByText(/Next decision in/)).toBeNull();
	});

	it("renders nothing when the deployment has no canary", async () => {
		api.canary.mockResolvedValue(null);
		const { container } = renderPanel();
		await waitFor(() => expect(api.canary).toHaveBeenCalled());
		expect(container.querySelector("section")).toBeNull();
	});
});
