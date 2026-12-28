import { Globe, Plus } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import type { ServiceTabContext } from "@/features/services/service-context";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { toast } from "@/ui/toast";
import { CheckDialog } from "./CheckDialog";
import { ChecksTable } from "./ChecksPanel";

const VANTAGES = [
	{ value: "control-plane", label: "From the control plane" },
	{ value: "node", label: "From the server" },
] as const;

function Content({ ctx }: { ctx: ServiceTabContext }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [creating, setCreating] = useState(false);
	const [vantage, setVantage] = useState<(typeof VANTAGES)[number]["value"]>("control-plane");
	const serviceId = ctx.service.id;
	const canCreate = useCan()("uptime:create");
	const add = useMutation(
		trpc.uptime.check.addFromService.mutationOptions({
			onSuccess: (result) => {
				void queryClient.invalidateQueries(trpc.uptime.pathFilter());
				toast.success(
					result.created.length === 0
						? "Every domain already has a check"
						: `Added ${result.created.length} ${result.created.length === 1 ? "check" : "checks"}`,
					result.skipped > 0
						? { description: `${result.skipped} already existed and were skipped.` }
						: {},
				);
			},
			onError: (e) => toast.error("Could not add checks", { description: apiError(e).message }),
		}),
	);

	return (
		<div className="flex flex-col gap-5">
			<SectionHeader
				id="uptime"
				description="Probes of this service's domains, and how often they answered. Incidents, maintenance and status pages are managed on the Uptime page."
				actions={
					canCreate ? (
						<>
							<Select
								size="sm"
								className="w-48"
								options={VANTAGES}
								value={vantage}
								onValueChange={(next) => setVantage(next === "node" ? "node" : "control-plane")}
							/>
							<Button
								variant="tint"
								leadingIcon={<Globe />}
								loading={add.isPending}
								loadingLabel="Adding"
								onClick={() => add.mutate({ serviceId, vantage })}
							>
								Add checks from domains
							</Button>
							<Button variant="outline" leadingIcon={<Plus />} onClick={() => setCreating(true)}>
								New check
							</Button>
						</>
					) : null
				}
			/>
			<ChecksTable serviceId={serviceId} onAdd={() => setCreating(true)} />
			<p className="text-xs text-faint">
				<Link to="/uptime" className="text-muted underline-offset-4 hover:underline">
					Open the Uptime page
				</Link>{" "}
				for incidents, maintenance and status pages.
			</p>
			{creating ? <CheckDialog open onOpenChange={setCreating} serviceId={serviceId} /> : null}
		</div>
	);
}

export function UptimeTab({ ctx }: { ctx: ServiceTabContext }) {
	return (
		<RequirePermission permission="uptime:read">
			<Content ctx={ctx} />
		</RequirePermission>
	);
}
