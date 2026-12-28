import { ArrowSquareOut } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { NewButton } from "@/features/new/NewChooser";
import { RequirePermission } from "@/features/org/RequirePermission";
import { ServiceLogs } from "@/features/runtime/LogsTab";
import { useDrainPages } from "@/features/services/hooks";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { SectionHeader } from "@/ui/section-header";
import { sectionMeta } from "@/ui/section-map";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";
import { defaultServiceId, logsNotice } from "./logs-model";
import { ServicePicker } from "./ServicePicker";

/** The service in the address (`?service=ID`), so a link or a reload lands on the same logs. */
const SERVICE_PARAM = "service";

function LogsBody() {
	const trpc = useTRPC();
	const [params, setParams] = useSearchParams();
	const query = useInfiniteQuery(
		trpc.service.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	useDrainPages(query);
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);

	if (query.isError) {
		return (
			<ErrorState
				title="Could not load your services"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isRefetching}
			/>
		);
	}
	if (query.isPending || query.hasNextPage) return <Skeleton className="h-40 w-full" />;
	if (items.length === 0) {
		const meta = sectionMeta("logs");
		return (
			<EmptyState
				variant="inline"
				className="py-20"
				icon={meta.icon}
				tone={meta.tone}
				title="No apps or databases yet"
				description="Logs show the output of your apps and databases. Create one and its output appears here."
				actions={<NewButton label="New app or database" />}
			/>
		);
	}

	const requested = params.get(SERVICE_PARAM);
	const chosen = items.find((s) => s.id === requested);
	const fallbackId = defaultServiceId(items);
	const selected = chosen ?? items.find((s) => s.id === fallbackId);
	if (!selected) return null;
	const missing = requested !== null && requested !== "" && chosen === undefined;
	const notice = logsNotice(selected);

	const bar = (): ReactNode => (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center gap-3">
				<div className="w-full sm:max-w-lg sm:flex-1">
					<ServicePicker
						items={items}
						value={selected.id}
						onValueChange={(id) => setParams({ [SERVICE_PARAM]: id }, { replace: true })}
					/>
				</div>
				<Button asChild variant="ghost">
					<Link to={`/projects/${selected.projectId}/services/${selected.id}`}>
						Open service
						<ArrowSquareOut aria-hidden className="size-4" />
					</Link>
				</Button>
			</div>
			{missing ? (
				<p role="status" className="text-[13px] text-muted">
					The service in this link does not exist or you cannot see it. Showing {selected.name}{" "}
					instead.
				</p>
			) : null}
			{notice ? (
				<p
					role="status"
					className="flex items-start gap-2.5 rounded-lg border bg-surface-1 px-3.5 py-2.5 text-[13px] leading-relaxed text-muted"
				>
					<StatusDot tone={notice.tone} className="mt-1.5" />
					{notice.text}
				</p>
			) : null}
		</div>
	);

	if (notice && !notice.streams) return bar();
	return <ServiceLogs serviceId={selected.id} serviceName={selected.name} header={bar()} />;
}

/** Logs of any service in the organization: pick one, then search and follow its output. */
export function LogsPage() {
	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<SectionHeader id="logs" level={1} />
			<RequirePermission permission="logs:read">
				<LogsBody />
			</RequirePermission>
		</div>
	);
}
