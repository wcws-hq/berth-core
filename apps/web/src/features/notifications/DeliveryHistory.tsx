import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { NotificationDeliveryStatus } from "@wcws/shared";
import { useMemo, useState } from "react";
import { SectionHeader } from "@/features/integrations/SectionHeader";
import { LoadMore } from "@/features/org/LoadMore";
import { formatDateTime, formatRelative } from "@/features/org/shared-ui";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Select } from "@/ui/select";
import { StatusDot } from "@/ui/status-dot";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import {
	type ChannelDto,
	DELIVERY_STATUS,
	DELIVERY_STATUS_OPTIONS,
	deliveryNote,
	eventLabel,
} from "./notification-model";

const ALL = "all";
/** Retries and slow providers change a delivery after the fact, so the list refreshes while it is visible. */
const REFRESH_MS = 10_000;

export function DeliveryHistory({ channels }: { channels: readonly ChannelDto[] }) {
	const trpc = useTRPC();
	const [channelId, setChannelId] = useState(ALL);
	const [status, setStatus] = useState(ALL);
	const filtered = channelId !== ALL || status !== ALL;

	const query = useInfiniteQuery(
		trpc.notification.delivery.list.infiniteQueryOptions(
			{
				limit: 25,
				...(channelId !== ALL ? { channelId } : {}),
				...(status !== ALL ? { status: status as NotificationDeliveryStatus } : {}),
			},
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				refetchInterval: REFRESH_MS,
			},
		),
	);

	const channelOptions = useMemo(
		() => [
			{ value: ALL, label: "All channels" },
			...channels.map((c) => ({ value: c.id, label: c.name })),
		],
		[channels],
	);
	const statusOptions = useMemo(
		() => [{ value: ALL, label: "Any status" }, ...DELIVERY_STATUS_OPTIONS],
		[],
	);
	const items = query.data?.pages.flatMap((p) => p.items) ?? [];

	return (
		<section aria-label="Delivery history" className="mt-10">
			<SectionHeader
				title="Delivery history"
				description="Every message sent to a channel, newest first. Failed messages are retried a few times before they are marked failed."
				actions={
					<>
						<Select
							size="sm"
							className="w-40"
							options={channelOptions}
							value={channelId}
							onValueChange={setChannelId}
						/>
						<Select
							size="sm"
							className="w-32"
							options={statusOptions}
							value={status}
							onValueChange={setStatus}
						/>
					</>
				}
			/>
			{query.isPending ? (
				<TableSkeleton rows={4} columns={6} />
			) : query.isError ? (
				<ErrorState
					title="Could not load the delivery history"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			) : items.length === 0 ? (
				<EmptyState
					icon={ClockCounterClockwise}
					title={filtered ? "No deliveries match these filters" : "Nothing has been sent yet"}
					description={
						filtered
							? "Try another channel or status."
							: "Messages show up here as soon as a rule matches an event, or when you send a test."
					}
					actions={
						filtered ? (
							<Button
								variant="outline"
								onClick={() => {
									setChannelId(ALL);
									setStatus(ALL);
								}}
							>
								Clear filters
							</Button>
						) : null
					}
				/>
			) : (
				<>
					<Table aria-label="Delivery history">
						<TableHeader>
							<TableRow>
								<TableHead>Status</TableHead>
								<TableHead>Event</TableHead>
								<TableHead>Channel</TableHead>
								<TableHead>Message</TableHead>
								<TableHead numeric>Attempts</TableHead>
								<TableHead>When</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{items.map((d) => {
								const info = DELIVERY_STATUS[d.status];
								const note = deliveryNote(d);
								return (
									<TableRow key={d.id} className="align-top">
										<TableCell>
											<Badge tone={info.tone} size="sm">
												<StatusDot tone={info.tone} size="sm" live={info.live} />
												{info.label}
											</Badge>
										</TableCell>
										<TableCell className="whitespace-nowrap">
											{eventLabel(d.event)}
											{d.isTest ? (
												<Badge size="sm" className="ml-2">
													Test
												</Badge>
											) : null}
										</TableCell>
										<TableCell className="whitespace-nowrap text-muted">
											{d.channelName ?? "Deleted channel"}
										</TableCell>
										<TableCell className="max-w-[26rem] py-2">
											<p className="truncate" title={d.title}>
												{d.title}
											</p>
											{note ? (
												<p
													className={`mt-0.5 line-clamp-2 break-words text-xs ${
														d.status === "failed" ? "text-danger" : "text-muted"
													}`}
													title={note}
												>
													{note}
												</p>
											) : null}
										</TableCell>
										<TableCell numeric>{d.attempts}</TableCell>
										<TableCell
											mono
											className="whitespace-nowrap text-muted"
											title={formatDateTime(d.createdAt)}
										>
											{formatRelative(d.createdAt)}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
					<LoadMore
						shown={items.length}
						hasNextPage={query.hasNextPage}
						loading={query.isFetchingNextPage}
						onLoadMore={() => void query.fetchNextPage()}
					/>
				</>
			)}
		</section>
	);
}
