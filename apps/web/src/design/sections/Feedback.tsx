import { Database, Plus } from "@phosphor-icons/react";
import { useState } from "react";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";
import { toast } from "@/ui/toast";
import { Demo, Section } from "../Section";

export function Feedback() {
	const [retrying, setRetrying] = useState(false);
	return (
		<Section
			id="feedback"
			title="Status, feedback and states"
			description="Colour appears only where it carries state. Loading is a skeleton that matches the final layout. Empty and error states say what to do next."
		>
			<Demo label="Badges">
				<Badge>queued</Badge>
				<Badge tone="accent">building</Badge>
				<Badge tone="success">healthy</Badge>
				<Badge tone="warn">degraded</Badge>
				<Badge tone="danger">failed</Badge>
				<Badge tone="info">scanning</Badge>
				<Badge tone="neutral" mono size="sm">
					rev 19
				</Badge>
			</Demo>
			<Demo label="Status dots (live ones pulse)">
				{(["muted", "accent", "success", "warn", "danger", "info"] as const).map((t) => (
					<span key={t} className="flex items-center gap-2 text-xs text-muted">
						<StatusDot tone={t} live={t === "accent" || t === "success"} size="lg" />
						{t}
					</span>
				))}
			</Demo>
			<Demo label="Toasts">
				<Button
					variant="outline"
					onClick={() =>
						toast.success("Deployment succeeded", {
							description: "storefront-api is serving rev 19 on fra-edge-01.",
						})
					}
				>
					Success
				</Button>
				<Button
					variant="outline"
					onClick={() =>
						toast.error("Healthcheck failed", {
							description: "Rolled back to rev 18 after 30 s without a 200.",
							action: { label: "View logs", onClick: () => undefined },
						})
					}
				>
					Error with action
				</Button>
				<Button variant="outline" onClick={() => toast.warn("Node is draining")}>
					Warning
				</Button>
				<Button variant="outline" onClick={() => toast.info("Agent updated to 0.3.2")}>
					Info
				</Button>
				<Button variant="outline" onClick={() => toast("Copied join token")}>
					Plain
				</Button>
			</Demo>
			<Demo label="Skeleton" className="items-stretch">
				<div className="flex w-full max-w-md flex-col gap-3 rounded-lg border p-4">
					<Skeleton className="h-4 w-40" />
					<Skeleton className="h-3 w-full" />
					<Skeleton className="h-3 w-5/6" />
					<div className="mt-1 flex gap-2">
						<Skeleton className="h-8 w-24" />
						<Skeleton className="h-8 w-20" />
					</div>
				</div>
			</Demo>
			<div className="grid gap-6 lg:grid-cols-2">
				<EmptyState
					icon={Database}
					title="No databases yet"
					description="Provision Postgres, MySQL or Redis from a template, then schedule backups to S3-compatible storage."
					actions={
						<Button variant="primary" leadingIcon={<Plus className="size-4" />}>
							New database
						</Button>
					}
				/>
				<ErrorState
					title="Could not load deployments"
					description="The control plane did not answer in time."
					error="GET /api/trpc/deployment.list: 504 Gateway Timeout"
					retrying={retrying}
					onRetry={() => {
						setRetrying(true);
						window.setTimeout(() => setRetrying(false), 1400);
					}}
				/>
			</div>
		</Section>
	);
}
