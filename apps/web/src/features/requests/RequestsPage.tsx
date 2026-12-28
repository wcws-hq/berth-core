import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTRPC } from "@/lib/trpc";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { RequestsPanel } from "./RequestsPanel";

/** `/requests`: the organization's traffic, optionally narrowed to one service. */
export function RequestsPage() {
	const trpc = useTRPC();
	const [serviceId, setServiceId] = useState("all");
	const projects = useQuery(trpc.project.list.queryOptions({ limit: 100 }));
	const services = useQuery({
		...trpc.service.list.queryOptions({ limit: 200 }),
		enabled: projects.isSuccess,
	});
	const options = [
		{ value: "all", label: "All services" },
		...(services.data?.items ?? []).map((s) => ({ value: s.id, label: s.name })),
	];
	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<SectionHeader
				id="requests"
				level={1}
				actions={
					<Select
						size="sm"
						className="w-56"
						options={options}
						value={serviceId}
						onValueChange={setServiceId}
					/>
				}
			/>
			<RequestsPanel key={serviceId} serviceId={serviceId === "all" ? undefined : serviceId} />
		</div>
	);
}
