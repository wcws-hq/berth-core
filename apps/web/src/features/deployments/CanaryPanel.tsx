import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { toast } from "@/ui/toast";
import {
	countdownText,
	latencyText,
	rateText,
	type ThresholdBar,
	thresholdBar,
	verdictLabel,
	verdictTone,
} from "./canary-model";

const REFRESH_MS = 3000;

type SideView = { requests: number; errorRatePct: number | null; p95Ms: number | null };

function Bar({ bar, label }: { bar: ThresholdBar; label: string }) {
	return (
		<div
			className="relative h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
			role="img"
			aria-label={label}
		>
			<div
				className={`h-full rounded-full ${bar.over ? "bg-danger" : "bg-[var(--sec-release)]"}`}
				style={{ width: `${Math.round(bar.fill * 100)}%` }}
			/>
			{bar.limit === null ? null : (
				<div
					className="absolute inset-y-0 w-px bg-foreground/70"
					style={{ left: `${Math.round(bar.limit * 100)}%` }}
					aria-hidden
				/>
			)}
		</div>
	);
}

function Metric(props: {
	name: string;
	canary: string;
	stable: string;
	canaryBar: ThresholdBar;
	stableBar: ThresholdBar;
	limitText: string | null;
}) {
	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-baseline justify-between gap-2">
				<span className="text-sm font-medium">{props.name}</span>
				{props.limitText ? <span className="text-xs text-muted">{props.limitText}</span> : null}
			</div>
			<div className="flex items-center gap-3">
				<span className="w-14 text-xs text-muted">Canary</span>
				<Bar bar={props.canaryBar} label={`Canary ${props.name} ${props.canary}`} />
				<span className="w-20 text-right font-mono text-xs">{props.canary}</span>
			</div>
			<div className="flex items-center gap-3">
				<span className="w-14 text-xs text-muted">Stable</span>
				<Bar bar={props.stableBar} label={`Stable ${props.name} ${props.stable}`} />
				<span className="w-20 text-right font-mono text-xs">{props.stable}</span>
			</div>
		</div>
	);
}

/** Live view of a stepped canary: step, weight, canary against stable, countdown, decisions and the verdict history. */
export function CanaryPanel({ deploymentId }: { deploymentId: string }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [confirm, setConfirm] = useState<"promote" | "abort" | null>(null);
	const query = useQuery({
		...trpc.deployment.canary.queryOptions({ id: deploymentId }),
		refetchInterval: (q) => (q.state.data?.active ? REFRESH_MS : false),
	});
	const promote = useMutation(trpc.deployment.promoteCanary.mutationOptions());
	const abort = useMutation(trpc.deployment.abortCanary.mutationOptions());
	const data = query.data;
	if (!data) return null;
	const { state, live, secondsLeft, active } = data;
	const { slo } = state;
	const canDecide = can("deployment:rollback") || can("service:deploy");
	const canary: SideView | null = live?.canary ?? null;
	const stable: SideView | null = live?.stable ?? null;
	const step = Math.min(state.stepIndex + 1, slo.steps.length);

	const decide = async (kind: "promote" | "abort") => {
		try {
			await (kind === "promote" ? promote : abort).mutateAsync({ id: deploymentId });
			void queryClient.invalidateQueries(trpc.deployment.pathFilter());
			toast.success(kind === "promote" ? "Promotion requested" : "Rollback requested");
		} catch (e) {
			toast.error("Could not send the decision", { description: apiError(e).message });
		}
	};

	return (
		<section
			aria-label="Canary rollout"
			data-tone="release"
			className="flex flex-col gap-5 rounded-lg border border-[var(--sec-release-line)] bg-surface-1 px-5 py-5"
		>
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex flex-col gap-1">
					<h2 className="text-sm font-semibold text-[var(--sec-release-fg)]">Canary rollout</h2>
					<p className="text-sm text-muted">
						{active
							? `Step ${step} of ${slo.steps.length}: the canary has ${state.weight}% of the traffic.`
							: (state.outcome ?? "The rollout has ended.")}
					</p>
					{active && secondsLeft !== null ? (
						<p className="font-mono text-xs text-muted">
							Next decision in {countdownText(secondsLeft)}
							{state.extensions > 0 ? ` (observed longer ${state.extensions}x)` : ""}
						</p>
					) : null}
				</div>
				{active && canDecide ? (
					<div className="flex gap-2">
						<Button variant="outline" onClick={() => setConfirm("promote")}>
							Promote now
						</Button>
						<Button variant="danger" onClick={() => setConfirm("abort")}>
							Roll back
						</Button>
					</div>
				) : null}
			</div>

			<ol className="flex items-center gap-2" aria-label="Traffic steps">
				{slo.steps.map((w, i) => (
					<li
						key={w}
						className={`rounded-full border px-2.5 py-0.5 font-mono text-xs ${
							i === state.stepIndex && active
								? "border-[var(--sec-release)] bg-[var(--sec-release-bg)] text-[var(--sec-release-fg)]"
								: i < state.stepIndex || !active
									? "text-foreground"
									: "text-muted"
						}`}
					>
						{w}%
					</li>
				))}
			</ol>

			{active && canary && stable ? (
				<div className="grid gap-5 sm:grid-cols-2">
					<Metric
						name="Error rate (5xx)"
						canary={rateText(canary.errorRatePct)}
						stable={rateText(stable.errorRatePct)}
						canaryBar={thresholdBar(canary.errorRatePct, slo.maxErrorRatePct)}
						stableBar={thresholdBar(stable.errorRatePct, slo.maxErrorRatePct)}
						limitText={`limit ${slo.maxErrorRatePct}%`}
					/>
					<Metric
						name="Latency (p95)"
						canary={latencyText(canary.p95Ms)}
						stable={latencyText(stable.p95Ms)}
						canaryBar={thresholdBar(canary.p95Ms, slo.maxP95Ms)}
						stableBar={thresholdBar(stable.p95Ms, slo.maxP95Ms)}
						limitText={slo.maxP95Ms === undefined ? null : `limit ${slo.maxP95Ms} ms`}
					/>
					<p className="text-xs text-muted sm:col-span-2">
						Requests in this step: {canary.requests} canary (needs {slo.minRequests}),{" "}
						{stable.requests} stable.
					</p>
				</div>
			) : null}

			{state.evaluations.length > 0 ? (
				<div className="overflow-x-auto">
					<table className="w-full text-left text-xs">
						<caption className="sr-only">Verdict history</caption>
						<thead className="text-muted">
							<tr>
								<th className="py-1 pr-3 font-medium">Step</th>
								<th className="py-1 pr-3 font-medium">Weight</th>
								<th className="py-1 pr-3 font-medium">Requests</th>
								<th className="py-1 pr-3 font-medium">Error rate</th>
								<th className="py-1 pr-3 font-medium">p95</th>
								<th className="py-1 font-medium">Verdict</th>
							</tr>
						</thead>
						<tbody>
							{state.evaluations.map((e) => (
								<tr key={`${e.endedAt}-${e.verdict}`} className="border-t" title={e.reason}>
									<td className="py-1.5 pr-3 font-mono">{e.step === 0 ? "-" : e.step}</td>
									<td className="py-1.5 pr-3 font-mono">{e.weight}%</td>
									<td className="py-1.5 pr-3 font-mono">
										{e.canary.requests} / {e.stable.requests}
									</td>
									<td className="py-1.5 pr-3 font-mono">
										{rateText(e.canary.errorRatePct)} / {rateText(e.stable.errorRatePct)}
									</td>
									<td className="py-1.5 pr-3 font-mono">
										{latencyText(e.canary.p95Ms)} / {latencyText(e.stable.p95Ms)}
									</td>
									<td
										className={`py-1.5 ${verdictTone(e.verdict) === "bad" ? "text-danger" : verdictTone(e.verdict) === "warn" ? "text-warning" : "text-success"}`}
									>
										{verdictLabel(e.verdict)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
					<p className="mt-2 text-xs text-muted">Canary / stable, each over the same window.</p>
				</div>
			) : null}

			<ConfirmDialog
				open={confirm !== null}
				onOpenChange={(open) => !open && setConfirm(null)}
				title={confirm === "promote" ? "Promote the canary now?" : "Roll the canary back now?"}
				description={
					confirm === "promote"
						? "All traffic moves to the new revision and the remaining steps are skipped."
						: "All traffic goes back to the stable revision and the canary is removed."
				}
				confirmLabel={confirm === "promote" ? "Promote now" : "Roll back"}
				tone={confirm === "promote" ? "default" : "danger"}
				onConfirm={async () => {
					if (confirm) await decide(confirm);
					setConfirm(null);
				}}
			/>
		</section>
	);
}
