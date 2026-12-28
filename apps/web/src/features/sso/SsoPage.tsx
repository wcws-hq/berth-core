import {
	CheckCircle,
	IdentificationCard,
	PencilSimple,
	Plus,
	Trash,
	WarningCircle,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { SectionHeader } from "@/features/integrations/SectionHeader";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert, formatDateTime, formatRelative } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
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
import { SsoProviderDialog } from "./SsoProviderDialog";
import {
	ENFORCE_CONFIRMATION,
	ENFORCE_OFF_CONFIRMATION,
	type SsoListData,
	type SsoProviderDto,
	ssoHints,
} from "./sso-admin-model";

function EnforceBlock({ data }: { data: SsoListData }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [confirming, setConfirming] = useState(false);
	const set = useMutation(
		trpc.sso.setEnforce.mutationOptions({
			onSuccess: (result) => {
				void queryClient.invalidateQueries(trpc.sso.pathFilter());
				toast.success(result.enforce ? "Single sign-on is required" : "Single sign-on is optional");
			},
		}),
	);
	const hasEnabled = data.items.some((p) => p.enabled);
	const locked = !can("sso:update") || (!data.enforce && !hasEnabled);
	const copy = data.enforce ? ENFORCE_OFF_CONFIRMATION : ENFORCE_CONFIRMATION;
	return (
		<div className="mb-6 flex items-start justify-between gap-6 border-y py-5">
			<div className="min-w-0">
				<label htmlFor="sso-enforce" className="text-[13px] font-medium text-fg">
					Require single sign-on
				</label>
				<p className="mt-1 max-w-[62ch] text-[13px] leading-relaxed text-muted">
					Everyone except owners must sign in through a provider below. Owners keep their password
					and passkeys as a break-glass way in if the provider is unavailable.
				</p>
				{!data.enforce && !hasEnabled ? (
					<p className="mt-1.5 text-xs text-faint">Add and enable a provider first.</p>
				) : null}
			</div>
			<Switch
				id="sso-enforce"
				checked={data.enforce}
				disabled={locked || set.isPending}
				onCheckedChange={() => setConfirming(true)}
			/>
			<ConfirmAction
				open={confirming}
				onOpenChange={setConfirming}
				tone={data.enforce ? "default" : "danger"}
				title={copy.title}
				description={
					<span className="flex flex-col gap-2">
						{copy.body.map((line) => (
							<span key={line}>{line}</span>
						))}
					</span>
				}
				confirmLabel={copy.confirmLabel}
				onConfirm={() => set.mutateAsync({ enforce: !data.enforce })}
			/>
		</div>
	);
}

function RedirectUri({ uri, allowPrivate }: { uri: string; allowPrivate: boolean }) {
	return (
		<div className="mb-6 text-[13px] leading-relaxed text-muted">
			<p>
				Register this redirect URI as an allowed callback at your identity provider, with the
				authorization code flow and PKCE:
			</p>
			<p className="mt-2 flex items-center gap-1">
				<code className="num min-w-0 break-all rounded-md border bg-surface-1 px-2 py-1 text-fg">
					{uri}
				</code>
				<CopyButton value={uri} label="Copy redirect URI" />
			</p>
			{allowPrivate ? null : (
				<p className="mt-2 text-xs text-faint">
					Providers on a private network are refused unless the organization policy allows them.
				</p>
			)}
		</div>
	);
}

function TestBadge({ provider }: { provider: SsoProviderDto }) {
	const t = provider.lastTest;
	if (t === null) return <span className="text-xs text-faint">Not tested</span>;
	return (
		<div className="max-w-[18rem]">
			<Badge tone={t.ok ? "success" : "danger"}>
				{t.ok ? (
					<CheckCircle aria-hidden weight="fill" className="size-3" />
				) : (
					<WarningCircle aria-hidden weight="fill" className="size-3" />
				)}
				{t.ok ? "Discovery works" : "Test failed"}
			</Badge>
			<p className="mt-1 text-xs leading-relaxed text-muted">{t.message}</p>
			<p className="num mt-0.5 text-[11px] text-faint">{formatDateTime(t.at)}</p>
		</div>
	);
}

function RecentActivity({ providers }: { providers: readonly SsoProviderDto[] }) {
	const trpc = useTRPC();
	const can = useCan();
	const allowed = can("audit:read");
	// SSO events carry no action of their own: logins and failures are the shared ones, told apart by metadata.
	const logins = useQuery({
		...trpc.audit.list.queryOptions({ limit: 50, action: "auth.login" }),
		enabled: allowed,
	});
	const failures = useQuery({
		...trpc.audit.list.queryOptions({ limit: 50, action: "auth.login_failed" }),
		enabled: allowed,
	});
	if (!allowed) return null;
	const entries = [...(logins.data?.items ?? []), ...(failures.data?.items ?? [])];
	const hints = ssoHints(entries, providers);
	return (
		<section className="mt-8" aria-label="Recent single sign-on activity">
			<h3 className="text-[13px] font-medium text-fg">Recent sign-ins and failures</h3>
			{logins.isPending || failures.isPending ? (
				<Skeleton className="mt-3 h-16 w-full" />
			) : hints.length === 0 ? (
				<p className="mt-2 text-[13px] text-muted">
					No single sign-on activity in the latest audit entries.
				</p>
			) : (
				<ul className="mt-3 divide-y divide-line rounded-lg border">
					{hints.map((h) => (
						<li key={h.id} className="flex items-start gap-3 px-3.5 py-2.5 text-[13px]">
							{h.ok ? (
								<CheckCircle
									aria-hidden
									weight="fill"
									className="mt-0.5 size-4 shrink-0 text-success"
								/>
							) : (
								<WarningCircle
									aria-hidden
									weight="fill"
									className="mt-0.5 size-4 shrink-0 text-danger"
								/>
							)}
							<span className="min-w-0 flex-1 text-fg">{h.text}</span>
							<span className="num shrink-0 text-xs text-faint" title={formatDateTime(h.at)}>
								{formatRelative(h.at)}
							</span>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function SsoContent() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [adding, setAdding] = useState(false);
	const [editing, setEditing] = useState<SsoProviderDto | null>(null);
	const [deleting, setDeleting] = useState<SsoProviderDto | null>(null);
	const [testing, setTesting] = useState<string | null>(null);

	const query = useQuery(trpc.sso.list.queryOptions());
	const refresh = () => queryClient.invalidateQueries(trpc.sso.pathFilter());
	const remove = useMutation(
		trpc.sso.delete.mutationOptions({
			onSuccess: () => {
				void refresh();
				toast.success("Provider deleted");
			},
		}),
	);
	const test = useMutation(
		trpc.sso.test.mutationOptions({
			onSuccess: (result) => {
				void refresh();
				if (result.ok) toast.success("Discovery works", { description: result.message });
				else toast.error("The provider check failed", { description: result.message });
			},
			onSettled: () => setTesting(null),
		}),
	);

	const addButton = can("sso:create") ? (
		<Button
			size="sm"
			variant="tint"
			leadingIcon={<Plus className="size-4" />}
			onClick={() => setAdding(true)}
		>
			Add provider
		</Button>
	) : null;

	let body: React.ReactNode;
	if (query.isPending) body = <TableSkeleton rows={3} columns={5} />;
	else if (query.isError) {
		body = (
			<ErrorState
				title="Could not load single sign-on"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	} else {
		const data = query.data;
		const showActions = can("sso:test") || can("sso:update") || can("sso:delete");
		body = (
			<>
				<EnforceBlock data={data} />
				<RedirectUri uri={data.redirectUri} allowPrivate={data.allowPrivate} />
				{test.isError ? (
					<FormAlert className="mb-4">{apiError(test.error).message}</FormAlert>
				) : null}
				{data.items.length === 0 ? (
					<EmptyState
						icon={IdentificationCard}
						tone="security"
						title="No identity providers yet"
						description="Connect an OpenID Connect provider so people sign in with their company account. New people are created on their first sign-in, with the role you choose here."
						actions={addButton}
					/>
				) : (
					<Table aria-label="Identity providers">
						<TableHeader>
							<TableRow>
								<TableHead>Provider</TableHead>
								<TableHead>Access</TableHead>
								<TableHead>Last test</TableHead>
								{showActions ? (
									<TableHead className="w-48">
										<span className="sr-only">Actions</span>
									</TableHead>
								) : null}
							</TableRow>
						</TableHeader>
						<TableBody>
							{data.items.map((p) => (
								<TableRow key={p.id}>
									<TableCell className="max-w-[22rem] align-top">
										<div className="flex items-center gap-2">
											<p className="font-medium">{p.name}</p>
											<Badge tone={p.enabled ? "success" : "neutral"} size="sm">
												{p.enabled ? "Enabled" : "Disabled"}
											</Badge>
										</div>
										<p className="num mt-0.5 truncate text-xs text-muted" title={p.issuer}>
											{p.issuer}
										</p>
										<p className="mt-1.5 text-[11px] text-faint">
											{p.identityCount} {p.identityCount === 1 ? "person" : "people"} signed in
											through it
										</p>
									</TableCell>
									<TableCell className="align-top">
										<p className="text-[13px]">
											Default role <span className="num text-fg">{p.defaultRole}</span>
										</p>
										<p className="mt-0.5 text-xs text-muted">{p.allowedDomains.join(", ")}</p>
										{p.roleMappings.length > 0 ? (
											<p className="mt-0.5 text-xs text-muted">
												{p.roleMappings.length} group{" "}
												{p.roleMappings.length === 1 ? "mapping" : "mappings"}
											</p>
										) : null}
									</TableCell>
									<TableCell className="align-top">
										<TestBadge provider={p} />
									</TableCell>
									{showActions ? (
										<TableCell className="align-top">
											<div className="flex items-center justify-end gap-1">
												{can("sso:test") ? (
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
												{can("sso:update") ? (
													<IconButton
														label={`Edit ${p.name}`}
														icon={<PencilSimple />}
														size="sm"
														onClick={() => setEditing(p)}
													/>
												) : null}
												{can("sso:delete") ? (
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
				)}
				<RecentActivity providers={data.items} />
				<SsoProviderDialog
					open={adding || editing !== null}
					provider={editing}
					redirectUri={data.redirectUri}
					onOpenChange={(o) => {
						if (!o) {
							setAdding(false);
							setEditing(null);
						}
					}}
				/>
				<ConfirmAction
					open={deleting !== null}
					onOpenChange={(o) => !o && setDeleting(null)}
					title={`Delete ${deleting?.name ?? "provider"}?`}
					description={
						deleting
							? `People who signed in through ${deleting.name} (${deleting.identityCount}) are unlinked, and their accounts stay. They can sign in with a password or passkey if they have one.`
							: ""
					}
					confirmLabel="Delete provider"
					onConfirm={async () => {
						if (deleting) await remove.mutateAsync({ id: deleting.id });
					}}
				/>
			</>
		);
	}

	return (
		<>
			<SectionHeader
				title="Single sign-on"
				section="sso"
				description="Let people sign in with your OpenID Connect provider. Accounts are created on first sign-in for the email domains you allow, and groups from the provider can decide the role."
				actions={addButton}
			/>
			{body}
		</>
	);
}

export function SsoPage() {
	return (
		<RequirePermission permission="sso:read">
			<SsoContent />
		</RequirePermission>
	);
}
