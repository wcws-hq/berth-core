import { LockKey } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { ServiceTabContext } from "@/features/services/service-context";
import { EmptyState } from "@/ui/empty-state";
import { SectionHeader } from "@/ui/section-header";
import { ContainerLogs } from "./ContainerLogs";

/**
 * The log viewer of one service under a heading of the caller's choosing. Shared by the service's Logs tab and the
 * Logs page, which differ only in what stands above it.
 */
export function ServiceLogs({
	serviceId,
	serviceName,
	header,
}: {
	serviceId: string;
	serviceName: string;
	header: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-4">
			{header}
			<ContainerLogs key={serviceId} serviceId={serviceId} serviceName={serviceName} />
		</div>
	);
}

/** The Logs tab of a service page. */
export function LogsTab({ ctx }: { ctx: ServiceTabContext }) {
	if (ctx.can.loaded && !ctx.can("logs:read")) {
		return (
			<div className="flex flex-col gap-5">
				<SectionHeader id="logs" />
				<EmptyState
					variant="inline"
					tone="logs"
					icon={LockKey}
					title="You do not have access to logs"
					description="Container logs can contain sensitive output, so they need the logs:read permission."
				/>
			</div>
		);
	}
	return (
		<ServiceLogs
			serviceId={ctx.service.id}
			serviceName={ctx.service.name}
			header={<SectionHeader id="logs" />}
		/>
	);
}
