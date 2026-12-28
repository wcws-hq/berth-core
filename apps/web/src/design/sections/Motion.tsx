import { useState } from "react";
import { ActivityFeed } from "@/ui/activity-feed";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { SecretField } from "@/ui/secret-field";
import { SpotlightTile } from "@/ui/spotlight-tile";
import { StatusDot } from "@/ui/status-dot";
import { MetricValue, ProgressText, WordReveal } from "@/ui/text-motion";
import { Demo, Section } from "../Section";
import { FEED } from "../sample-data";

const PROJECTS = [
	{ name: "storefront", services: 4, envs: "production, staging", state: "success" as const },
	{ name: "ledger", services: 2, envs: "production", state: "accent" as const },
	{ name: "media-pipeline", services: 3, envs: "staging", state: "warn" as const },
];

export function Motion() {
	const [replay, setReplay] = useState(0);
	return (
		<Section
			id="motion"
			title="Motion"
			description="Each effect has one job: count up a metric, shimmer work in progress, light the tile you are about to open, decrypt a secret on reveal, stagger an activity feed."
		>
			<Demo label="Page title, metric and progress label">
				<div className="flex w-full flex-wrap items-end gap-x-12 gap-y-6">
					<div key={replay} className="text-[1.625rem] font-semibold tracking-tight">
						<WordReveal text="Deployments" />
					</div>
					<div className="num text-3xl font-medium tracking-tight">
						<MetricValue key={replay} value={1284} duration={1.4} />
						<span className="ml-1 text-sm text-faint">builds</span>
					</div>
					<div className="text-sm">
						<ProgressText
							text="Building storefront-api"
							color="#a1a1aa"
							shineColor="#f4f4f5"
							speed={2.2}
						/>
					</div>
					<Button variant="ghost" size="sm" onClick={() => setReplay((n) => n + 1)}>
						Replay
					</Button>
				</div>
			</Demo>
			<Demo label="Spotlight tiles (hover)" className="items-stretch">
				<div className="grid w-full gap-3 md:grid-cols-[1.5fr_1fr]">
					{PROJECTS.map((p, i) => (
						<SpotlightTile key={p.name} className={i === 0 ? "md:row-span-2" : undefined}>
							<div className="flex items-center justify-between">
								<span className="text-[13px] font-medium text-fg">{p.name}</span>
								<StatusDot tone={p.state} live={p.state === "accent"} />
							</div>
							<p className="mt-1 text-xs text-muted">{p.envs}</p>
							<div className="mt-6 flex items-center justify-between">
								<span className="num text-xs text-faint">{p.services} services</span>
								<Badge size="sm" tone="neutral">
									updated 3 min ago
								</Badge>
							</div>
						</SpotlightTile>
					))}
				</div>
			</Demo>
			<div className="grid gap-10 lg:grid-cols-2">
				<Demo label="Secret reveal (auto re-masks)" className="flex-col items-stretch">
					<SecretField
						value="whsec_3f9c1a7e5b2d4086a1c7e9f0d2b4a6c8"
						label="STRIPE_WEBHOOK_KEY"
						autoHideMs={15000}
					/>
					<SecretField
						onReveal={() =>
							new Promise((_, reject) =>
								window.setTimeout(
									() => reject(new Error("You do not have secret:reveal permission.")),
									700,
								),
							)
						}
						label="DATABASE_URL"
					/>
				</Demo>
				<Demo label="Activity feed" className="flex-col items-stretch">
					<ActivityFeed items={FEED} maxHeight={300} />
				</Demo>
			</div>
		</Section>
	);
}
