import type { ServiceTabContext } from "@/features/services/service-context";
import { SectionHeader } from "@/ui/section-header";
import { RequestsPanel } from "./RequestsPanel";

/** Requests of one service: its routes' traffic from the edge proxy access log. */
export function RequestsTab({ ctx }: { ctx: ServiceTabContext }) {
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="requests" />
			<RequestsPanel serviceId={ctx.service.id} />
		</div>
	);
}
