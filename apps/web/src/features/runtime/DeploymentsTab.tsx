import { RocketLaunch } from "@phosphor-icons/react";
import { useState } from "react";
import { DeploymentsList } from "@/features/deployments/DeploymentsList";
import { FILTER_STATUSES, statusFilter } from "@/features/deployments/deployment-model";
import { useCan } from "@/features/org/use-me";
import type { ServiceTabContext } from "@/features/services/service-context";
import { Field } from "@/ui/field";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { DeployHook } from "./DeployHook";

/** Deployment history of one service, live. Rows open the full pipeline and log. */
export function DeploymentsTab({ ctx }: { ctx: ServiceTabContext }) {
	const can = useCan();
	const [status, setStatus] = useState("any");
	const filters = {
		serviceId: ctx.service.id,
		...(statusFilter(status) ? { status: statusFilter(status) } : {}),
	};
	if (can.loaded && !can("deployment:read")) {
		return (
			<div className="flex flex-col gap-5">
				<SectionHeader id="deployments" />
				<p className="flex items-center gap-2 text-[13px] text-muted">
					<RocketLaunch aria-hidden className="size-4" />
					Deployment history needs the deployment:read permission.
				</p>
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-5">
			<SectionHeader
				id="deployments"
				actions={
					<Field label="Status" hideLabel className="w-44">
						<Select options={FILTER_STATUSES} value={status} onValueChange={setStatus} />
					</Field>
				}
			/>
			<DeploymentsList filters={filters} showService={false} filtered={status !== "any"} />
			{can("service:update") ? <DeployHook serviceId={ctx.service.id} /> : null}
		</div>
	);
}
