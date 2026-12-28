import { CaretLeft, GitBranch, Lock, ShieldCheck } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { LoadMore } from "@/features/org/LoadMore";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { relativeTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Sheet, SheetContent } from "@/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { BranchItems, ListSkeleton, RepositoryList } from "./git-lists";
import { canBrowse, DELIVERY_TONE, GIT_KIND_INFO, type GitKind } from "./git-model";
import { RevealedValue } from "./RevealedValue";

export interface GitProviderRow {
	id: string;
	name: string;
	kind: GitKind;
	baseUrl: string | null;
	authMode: "token" | "app";
	appName: string | null;
}

export type GitSheetTab = "repositories" | "webhook" | "deliveries";

export function GitProviderSheet({
	provider,
	tab,
	onTabChange,
	onClose,
}: {
	provider: GitProviderRow;
	tab: GitSheetTab;
	onTabChange: (tab: GitSheetTab) => void;
	onClose: () => void;
}) {
	return (
		<Sheet open onOpenChange={(o) => !o && onClose()}>
			<SheetContent
				width="w-[min(38rem,100vw)]"
				title={provider.name}
				description={`${GIT_KIND_INFO[provider.kind].label}${provider.baseUrl ? ` at ${provider.baseUrl}` : ""}`}
			>
				<Tabs value={tab} onValueChange={(v) => onTabChange(v as GitSheetTab)}>
					<TabsList className="px-5">
						<TabsTrigger value="repositories">Repositories</TabsTrigger>
						<TabsTrigger value="webhook">Webhook</TabsTrigger>
						<TabsTrigger value="deliveries">Deliveries</TabsTrigger>
					</TabsList>
					<TabsContent value="repositories" className="p-5">
						<RepositoriesTab provider={provider} />
					</TabsContent>
					<TabsContent value="webhook" className="p-5">
						<WebhookTab provider={provider} />
					</TabsContent>
					<TabsContent value="deliveries" className="p-5">
						<DeliveriesTab providerId={provider.id} />
					</TabsContent>
				</Tabs>
			</SheetContent>
		</Sheet>
	);
}

function RepositoriesTab({ provider }: { provider: GitProviderRow }) {
	const [selected, setSelected] = useState<string | null>(null);
	if (!canBrowse(provider.kind)) {
		return (
			<EmptyState
				variant="inline"
				icon={GitBranch}
				title="Browsing is not available"
				description="Generic Git servers only support cloning over https. Enter the repository address when you create a service."
			/>
		);
	}
	return selected ? (
		<BranchList providerId={provider.id} repository={selected} onBack={() => setSelected(null)} />
	) : (
		<RepositoryList
			providerId={provider.id}
			emptyDescription="This token cannot see any repository. Check its scopes or the account it belongs to."
			onSelect={(r) => setSelected(r.fullName)}
		/>
	);
}

function BranchList({
	providerId,
	repository,
	onBack,
}: {
	providerId: string;
	repository: string;
	onBack: () => void;
}) {
	return (
		<div className="flex flex-col gap-3">
			<div className="flex items-center gap-2">
				<Button
					size="sm"
					variant="ghost"
					leadingIcon={<CaretLeft className="size-4" />}
					onClick={onBack}
				>
					Repositories
				</Button>
				<span className="num min-w-0 truncate text-[13px] text-fg">{repository}</span>
			</div>
			<BranchItems providerId={providerId} repository={repository} />
		</div>
	);
}

function WebhookTab({ provider }: { provider: GitProviderRow }) {
	const trpc = useTRPC();
	const can = useCan();
	const reveal = useMutation(trpc.gitProvider.webhookInfo.mutationOptions());
	const { reset } = reveal;
	const hide = useCallback(() => reset(), [reset]);

	if (provider.authMode === "app") {
		return (
			<div className="flex flex-col gap-4">
				<FormAlert tone="success">Webhooks are automatic</FormAlert>
				<p className="text-[13px] leading-relaxed text-muted">
					{provider.appName ? `The GitHub App ${provider.appName}` : "The GitHub App"} sends pushes
					and pull requests for every repository you installed it on. There is no webhook address or
					secret to copy. The Deliveries tab lists what arrived.
				</p>
			</div>
		);
	}

	if (!can("gitProvider:update")) {
		return (
			<EmptyState
				variant="inline"
				icon={Lock}
				title="Webhook details are restricted"
				description="Revealing the webhook secret needs the gitProvider:update permission."
			/>
		);
	}

	const data = reveal.data;
	return (
		<div className="flex flex-col gap-4">
			<p className="text-[13px] leading-relaxed text-muted">
				Point a webhook in the {GIT_KIND_INFO[provider.kind].label} repository settings at this
				control plane so pushes and pull requests trigger deployments. Showing the secret is written
				to the audit log.
			</p>
			{reveal.isError ? <FormAlert>{apiError(reveal.error).message}</FormAlert> : null}
			{data ? (
				<div className="flex flex-col gap-4">
					<div className="flex flex-col gap-1.5">
						<span className="text-xs font-medium text-muted">Payload URL</span>
						<RevealedValue label="Webhook URL" value={data.url} onHide={hide} />
					</div>
					<div className="flex flex-col gap-1.5">
						<span className="text-xs font-medium text-muted">Secret</span>
						<RevealedValue label="Webhook secret" value={data.secret} onHide={hide} />
					</div>
					<dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px]">
						<dt className="text-muted">Content type</dt>
						<dd className="num flex items-center gap-1 text-fg">
							{data.contentType}
							<CopyButton value={data.contentType} label="Copy content type" />
						</dd>
						<dt className="text-muted">Events</dt>
						<dd className="flex flex-wrap gap-1.5">
							{data.events.map((e) => (
								<Badge key={e} mono>
									{e}
								</Badge>
							))}
						</dd>
						<dt className="text-muted">Signing</dt>
						<dd className="text-fg">{data.authentication}</dd>
					</dl>
					<p className="text-xs text-faint">These values hide themselves after 30 seconds.</p>
				</div>
			) : (
				<div>
					<Button
						variant="primary"
						loading={reveal.isPending}
						loadingLabel="Revealing"
						leadingIcon={<ShieldCheck className="size-4" />}
						onClick={() => reveal.mutate({ id: provider.id })}
					>
						Reveal webhook details
					</Button>
				</div>
			)}
		</div>
	);
}

function DeliveriesTab({ providerId }: { providerId: string }) {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.webhook.deliveries.infiniteQueryOptions(
			{ gitProviderId: providerId, limit: 25 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, refetchInterval: 15_000 },
		),
	);
	if (query.isPending) return <ListSkeleton />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load deliveries"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	const items = query.data.pages.flatMap((p) => p.items);
	if (items.length === 0) {
		return (
			<EmptyState
				variant="inline"
				icon={GitBranch}
				title="No deliveries yet"
				description="Once the repository webhook is configured, every delivery shows up here with its outcome. Payloads are not stored."
			/>
		);
	}
	return (
		<div className="flex flex-col gap-1">
			<ul className="divide-y divide-line-faint rounded-lg border">
				{items.map((d) => (
					<li key={d.id} className="flex flex-col gap-1 px-3 py-2.5">
						<div className="flex items-center justify-between gap-3">
							<span className="flex min-w-0 items-center gap-2">
								<Badge tone={DELIVERY_TONE[d.status]} size="sm">
									{d.status}
								</Badge>
								<span className="num truncate text-[13px] text-fg">{d.event}</span>
							</span>
							<span className="num shrink-0 text-xs text-faint">{relativeTime(d.receivedAt)}</span>
						</div>
						<span className="num truncate text-xs text-faint" title={d.deliveryId}>
							{d.deliveryId}
						</span>
						{d.error ? <span className="text-xs text-danger">{d.error}</span> : null}
					</li>
				))}
			</ul>
			<LoadMore
				shown={items.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
		</div>
	);
}
