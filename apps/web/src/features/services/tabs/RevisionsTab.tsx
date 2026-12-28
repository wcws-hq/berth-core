import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CodeBlock } from "@/ui/code-block";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { DiffList } from "../DiffList";
import { absoluteTime, relativeTime } from "../format";
import type { ServiceTabContext } from "../service-context";
import { diffSpecs } from "../spec-diff";
import { toYaml } from "../spec-yaml";

function useRevisionSpec(id: string | undefined) {
	const trpc = useTRPC();
	return useQuery({
		...trpc.service.revision.queryOptions({ id: id ?? "" }),
		enabled: id !== undefined,
		// revisions are immutable, so a fetched one never goes stale
		staleTime: Number.POSITIVE_INFINITY,
	});
}

function RevisionsBody({ ctx }: { ctx: ServiceTabContext }) {
	const trpc = useTRPC();
	const { service } = ctx;
	const list = useInfiniteQuery(
		trpc.service.revisions.infiniteQueryOptions(
			{ serviceId: service.id, limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const revisions = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);

	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [againstId, setAgainstId] = useState<string | null>(null);
	const selected = revisions.find((r) => r.id === selectedId) ?? revisions[0];
	// default comparison: the revision just before the selected one
	const againstDefault = selected
		? revisions.find((r) => r.number === selected.number - 1)
		: undefined;
	const against =
		revisions.find((r) => r.id === againstId && r.id !== selected?.id) ?? againstDefault;

	const target = useRevisionSpec(selected?.id);
	const base = useRevisionSpec(against?.id);
	const entries = useMemo(
		() => (target.data && base.data ? diffSpecs(base.data.spec, target.data.spec) : null),
		[target.data, base.data],
	);

	if (list.isPending) {
		return (
			<div className="grid gap-6 lg:grid-cols-[22rem_minmax(0,1fr)]" aria-busy="true">
				<Skeleton className="h-72" />
				<Skeleton className="h-72" />
			</div>
		);
	}
	if (list.isError) {
		return (
			<ErrorState
				title="Could not load revisions"
				error={list.error}
				onRetry={() => void list.refetch()}
				retrying={list.isRefetching}
			/>
		);
	}
	if (revisions.length === 0 || !selected) {
		return (
			<EmptyState
				icon={ClockCounterClockwise}
				tone="release"
				title="No revisions yet"
				description="Every saved change to this service's configuration creates an immutable revision you can compare and restore."
			/>
		);
	}

	const otherOptions = revisions
		.filter((r) => r.id !== selected.id)
		.map((r) => ({ value: r.id, label: `#${r.number}${r.note ? `: ${r.note}` : ""}` }));

	return (
		<div className="grid gap-8 lg:grid-cols-[22rem_minmax(0,1fr)]">
			<section aria-label="Revision history" className="min-w-0">
				<ol className="relative flex flex-col">
					{revisions.map((r) => {
						const active = r.id === selected.id;
						return (
							<li key={r.id}>
								<button
									data-tone="release"
									type="button"
									aria-current={active ? "true" : undefined}
									onClick={() => {
										setSelectedId(r.id);
										setAgainstId(null);
									}}
									className={cn(
										"group relative flex w-full flex-col gap-1 rounded-lg border px-3.5 py-3 text-left transition-colors focus-ring",
										active
											? "border-sec-line bg-sec-bg"
											: "border-transparent hover:bg-white/[0.04]",
									)}
								>
									<span className="flex items-center gap-2">
										<span className="num text-[13px] font-medium text-fg">#{r.number}</span>
										{r.id === service.currentRevisionId ? (
											<Badge tone="accent" size="sm">
												Current
											</Badge>
										) : null}
										<span className="num ml-auto text-[11px] text-faint">
											{r.specHash.slice(0, 7)}
										</span>
									</span>
									<span className="truncate text-[13px] text-muted">{r.note || "No note"}</span>
									<span className="text-xs text-faint">
										{ctx.memberName(r.createdBy)} <span aria-hidden>/</span>{" "}
										<time dateTime={r.createdAt} title={absoluteTime(r.createdAt)}>
											{relativeTime(r.createdAt)}
										</time>
									</span>
								</button>
							</li>
						);
					})}
				</ol>
				{list.hasNextPage ? (
					<Button
						variant="outline"
						size="sm"
						className="mt-3"
						loading={list.isFetchingNextPage}
						onClick={() => void list.fetchNextPage()}
					>
						Load older revisions
					</Button>
				) : null}
			</section>

			<section aria-label={`Revision ${selected.number}`} className="flex min-w-0 flex-col gap-5">
				<div className="flex flex-wrap items-end justify-between gap-4">
					<div>
						<h2 className="text-[15px] font-medium tracking-tight text-fg">
							Revision <span className="num">#{selected.number}</span>
						</h2>
						<p className="mt-1 text-xs text-muted">
							Saved by {ctx.memberName(selected.createdBy)} on {absoluteTime(selected.createdAt)}.
							Revisions cannot be edited.
						</p>
					</div>
					{!ctx.readOnly && target.data ? (
						<Button
							variant="outline"
							size="sm"
							onClick={() => {
								ctx.draft.load(target.data.spec);
								ctx.openTab("configuration");
							}}
						>
							Restore as draft
						</Button>
					) : null}
				</div>

				<Tabs defaultValue="diff">
					<TabsList>
						<TabsTrigger value="diff">Changes</TabsTrigger>
						<TabsTrigger value="spec">Spec</TabsTrigger>
					</TabsList>
					<TabsContent value="diff" className="flex flex-col gap-4 pt-5">
						{otherOptions.length === 0 ? (
							<p className="text-[13px] text-muted">
								This is the first revision, so there is nothing to compare it with.
							</p>
						) : (
							<>
								<div className="flex flex-wrap items-center gap-3">
									<span className="text-[13px] text-muted">Compared with</span>
									<div className="w-64">
										<Select
											options={otherOptions}
											value={against?.id}
											placeholder="Choose a revision"
											onValueChange={setAgainstId}
										/>
									</div>
								</div>
								{target.isError || base.isError ? (
									<ErrorState
										title="Could not load the revision"
										error={target.error ?? base.error}
										onRetry={() => {
											void target.refetch();
											void base.refetch();
										}}
									/>
								) : entries === null ? (
									<Skeleton className="h-40 w-full" />
								) : (
									<DiffList
										entries={entries}
										emptyLabel="These two revisions have identical specs."
									/>
								)}
							</>
						)}
					</TabsContent>
					<TabsContent value="spec" className="pt-5">
						{target.data ? (
							<CodeBlock
								code={toYaml(target.data.spec)}
								language="yaml"
								title={`revision-${selected.number}.yaml`}
								maxHeight={560}
							/>
						) : target.isError ? (
							<ErrorState title="Could not load the revision" error={target.error} />
						) : (
							<Skeleton className="h-56 w-full" />
						)}
					</TabsContent>
				</Tabs>
			</section>
		</div>
	);
}

export function RevisionsTab({ ctx }: { ctx: ServiceTabContext }) {
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="revisions" />
			<RevisionsBody ctx={ctx} />
		</div>
	);
}
