import { DEPLOYMENT_STATUSES, type DeploymentStatus } from "@wcws/shared";
import { useEffect, useState } from "react";
import { Button } from "@/ui/button";
import { DeployTimeline } from "@/ui/deploy-timeline";
import type { StageKey } from "@/ui/deploy-timeline-model";
import { Select } from "@/ui/select";
import { Demo, Section } from "../Section";

const FLOW: DeploymentStatus[] = [
	"queued",
	"building",
	"pushing",
	"scanning",
	"deploying",
	"healthcheck",
	"succeeded",
];
const DURATIONS = { queued: 1800, build: 48_200, push: 9_400, scan: 14_100, deploy: 7_300 };

export function Pipeline() {
	const [status, setStatus] = useState<DeploymentStatus>("building");
	const [playing, setPlaying] = useState(false);
	const failedAt: StageKey | undefined =
		status === "failed" || status === "cancelled" || status === "rolled_back"
			? "healthcheck"
			: undefined;

	useEffect(() => {
		if (!playing) return;
		const id = window.setInterval(() => {
			setStatus((s) => {
				const i = FLOW.indexOf(s);
				if (i < 0 || i >= FLOW.length - 1) {
					setPlaying(false);
					return s;
				}
				return FLOW[i + 1] ?? s;
			});
		}, 1600);
		return () => window.clearInterval(id);
	}, [playing]);

	return (
		<Section
			id="pipeline"
			title="Deploy timeline"
			description="Driven entirely by the deployment status. The rails advance, the running stage shimmers, and failures and rollbacks are drawn explicitly."
		>
			<div className="rounded-lg border p-6">
				<DeployTimeline status={status} failedAt={failedAt} durationsMs={DURATIONS} />
			</div>
			<Demo label="Drive it">
				<div className="w-48">
					<Select
						value={status}
						onValueChange={(v) => {
							setPlaying(false);
							setStatus(v as DeploymentStatus);
						}}
						options={DEPLOYMENT_STATUSES.map((s) => ({ value: s, label: s }))}
					/>
				</div>
				<Button
					variant="outline"
					onClick={() => {
						setStatus("queued");
						setPlaying(true);
					}}
				>
					Play a deployment
				</Button>
			</Demo>
			<div className="divide-y rounded-lg border">
				{DEPLOYMENT_STATUSES.map((s) => (
					<div key={s} className="grid items-center gap-3 px-4 py-4 md:grid-cols-[8rem_1fr]">
						<span className="num text-xs text-muted">{s}</span>
						<DeployTimeline
							status={s}
							failedAt={
								s === "failed" || s === "cancelled" || s === "rolled_back" ? "scan" : undefined
							}
							orientation="horizontal"
						/>
					</div>
				))}
			</div>
			<Demo label="Vertical (used below 768px) and with a skipped build stage">
				<div className="rounded-lg border p-5">
					<DeployTimeline status="deploying" orientation="vertical" />
				</div>
				<div className="rounded-lg border p-5">
					<DeployTimeline status="scanning" skipped={["build"]} orientation="vertical" />
				</div>
			</Demo>
		</Section>
	);
}
