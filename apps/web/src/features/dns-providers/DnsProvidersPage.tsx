import {
	CheckCircle,
	GlobeHemisphereWest,
	PencilSimple,
	Plus,
	Trash,
	WarningCircle,
} from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { SectionHeader } from "@/features/integrations/SectionHeader";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert, formatDateTime } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import { toast } from "@/ui/toast";
import { DnsProviderDialog } from "./DnsProviderDialog";
import {
	type DnsProviderDto,
	deleteDescription,
	duplicateKinds,
	KIND_LIMIT,
	KIND_SPECS,
	KUBERNETES_LIMIT,
	testState,
	usedByLabel,
	WILDCARD_EXPLAINER,
} from "./dns-provider-model";

function Explainer() {
	return (
		<div
			data-tone="network"
			className="mb-6 grid gap-x-10 gap-y-4 border-y py-5 text-[13px] leading-relaxed text-muted md:grid-cols-2"
		>
			<div>
				<h3 className="text-[13px] font-medium text-fg">Why a service needs one</h3>
				<p className="mt-1">{WILDCARD_EXPLAINER}</p>
			</div>
			<div>
				<h3 className="text-[13px] font-medium text-fg">Where it works</h3>
				<p className="mt-1">{KUBERNETES_LIMIT}</p>
				<p className="mt-2">{KIND_LIMIT}</p>
			</div>
		</div>
	);
}

function TestResult({ provider }: { provider: DnsProviderDto }) {
	const result = testState(provider.lastTest);
	if (result.state === "untested") {
		return <span className="text-xs text-faint">{result.label}</span>;
	}
	const ok = result.state === "ok";
	return (
		<div className="max-w-[20rem]">
			<Badge tone={ok ? "success" : "danger"}>
				{ok ? (
					<CheckCircle aria-hidden weight="fill" className="size-3" />
				) : (
					<WarningCircle aria-hidden weight="fill" className="size-3" />
				)}
				{result.label}
			</Badge>
			<p className="mt-1 text-xs leading-relaxed text-muted">{result.message}</p>
			<p className="num mt-0.5 text-[11px] text-faint">{formatDateTime(result.at)}</p>
		</div>
	);
}

function ProvidersList({ onAdd }: { onAdd: () => void }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [editing, setEditing] = useState<DnsProviderDto | null>(null);
	const [deleting, setDeleting] = useState<DnsProviderDto | null>(null);
	const [testing, setTesting] = useState<string | null>(null);

	const query = useInfiniteQuery(
		trpc.dnsProvider.list.infiniteQueryOptions(
			{ limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const refresh = () => queryClient.invalidateQueries(trpc.dnsProvider.pathFilter());
	const remove = useMutation(
		trpc.dnsProvider.delete.mutationOptions({
			onSuccess: () => {
				void refresh();
				toast.success("DNS provider deleted");
			},
		}),
	);
	const test = useMutation(
		trpc.dnsProvider.test.mutationOptions({
			onSuccess: (result) => {
				void refresh();
				if (result.ok) toast.success("Credentials work", { description: result.message });
				else toast.error("The provider refused the credentials", { description: result.message });
			},
			onSettled: () => setTesting(null),
		}),
	);

	if (query.isPending) return <TableSkeleton rows={3} columns={4} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load DNS providers"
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
				icon={GlobeHemisphereWest}
				tone="network"
				title="No DNS providers yet"
				description="Add the credentials of the DNS provider that hosts your zone. A domain on a service can then name it to get a Let's Encrypt certificate through a DNS challenge, including a wildcard."
				actions={
					can("dnsProvider:create") ? (
						<Button variant="tint" leadingIcon={<Plus className="size-4" />} onClick={onAdd}>
							Add DNS provider
						</Button>
					) : null
				}
			/>
		);
	}

	const duplicates = duplicateKinds(items);
	const showActions =
		can("dnsProvider:test") || can("dnsProvider:update") || can("dnsProvider:delete");
	return (
		<>
			{duplicates.length > 0 ? (
				<FormAlert tone="warn" className="mb-4">
					More than one provider of the kind {duplicates.map((k) => KIND_SPECS[k].label).join(", ")}{" "}
					exists. {KIND_LIMIT}
				</FormAlert>
			) : null}
			{test.isError ? <FormAlert className="mb-4">{apiError(test.error).message}</FormAlert> : null}
			<Table aria-label="DNS providers">
				<TableHeader>
					<TableRow>
						<TableHead>Provider</TableHead>
						<TableHead>Last test</TableHead>
						<TableHead>Used by</TableHead>
						{showActions ? (
							<TableHead className="w-48">
								<span className="sr-only">Actions</span>
							</TableHead>
						) : null}
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((p) => (
						<TableRow key={p.id}>
							<TableCell className="align-top">
								<p className="font-medium">{p.name}</p>
								<p className="mt-0.5 text-xs text-muted">{KIND_SPECS[p.kind].label}</p>
								<p className="mt-1.5 text-[11px] text-faint">Added {formatDateTime(p.createdAt)}</p>
							</TableCell>
							<TableCell className="align-top">
								<TestResult provider={p} />
							</TableCell>
							<TableCell className="align-top">
								<span className={p.usedBy.length === 0 ? "text-xs text-faint" : "text-[13px]"}>
									{usedByLabel(p.usedBy)}
								</span>
							</TableCell>
							{showActions ? (
								<TableCell className="align-top">
									<div className="flex items-center justify-end gap-1">
										{can("dnsProvider:test") ? (
											<Button
												size="sm"
												variant="outline"
												loading={testing === p.id}
												loadingLabel="Testing"
												aria-label={`Test ${p.name}`}
												onClick={() => {
													setTesting(p.id);
													test.mutate({ id: p.id });
												}}
											>
												Test
											</Button>
										) : null}
										{can("dnsProvider:update") ? (
											<IconButton
												label={`Edit ${p.name}`}
												icon={<PencilSimple />}
												size="sm"
												onClick={() => setEditing(p)}
											/>
										) : null}
										{can("dnsProvider:delete") ? (
											<IconButton
												label={`Delete ${p.name}`}
												icon={<Trash />}
												size="sm"
												onClick={() => setDeleting(p)}
											/>
										) : null}
									</div>
								</TableCell>
							) : null}
						</TableRow>
					))}
				</TableBody>
			</Table>
			<LoadMore
				shown={items.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
			<DnsProviderDialog
				open={editing !== null}
				provider={editing}
				onOpenChange={(o) => {
					if (!o) setEditing(null);
				}}
			/>
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.name ?? "DNS provider"}?`}
				description={deleting ? deleteDescription(deleting) : ""}
				confirmLabel="Delete provider"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</>
	);
}

function DnsProvidersContent() {
	const can = useCan();
	const [adding, setAdding] = useState(false);
	return (
		<>
			<SectionHeader
				title="DNS providers"
				section="dnsProviders"
				description="Credentials for the DNS provider that hosts your zones. Services use them to get certificates through a DNS challenge, which is the only way to get a wildcard certificate from Let's Encrypt."
				actions={
					can("dnsProvider:create") ? (
						<Button
							size="sm"
							variant="tint"
							leadingIcon={<Plus className="size-4" />}
							onClick={() => setAdding(true)}
						>
							Add DNS provider
						</Button>
					) : null
				}
			/>
			<Explainer />
			<ProvidersList onAdd={() => setAdding(true)} />
			<DnsProviderDialog open={adding} provider={null} onOpenChange={setAdding} />
		</>
	);
}

export function DnsProvidersPage() {
	return (
		<RequirePermission permission="dnsProvider:read">
			<DnsProvidersContent />
		</RequirePermission>
	);
}
