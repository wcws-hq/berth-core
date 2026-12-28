import { LockKey, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useCan } from "@/features/org/use-me";
import { relativeTime } from "@/features/services/format";
import { apiError, useTRPC, useTRPCClient } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { Tooltip } from "@/ui/tooltip";
import { CreateSecretDialog, UpdateSecretDialog } from "./SecretDialogs";
import { SecretReveal } from "./SecretReveal";
import { useEnvironmentSecrets, useInvalidateSecrets } from "./use-secrets";

export interface SecretsPanelProps {
	environmentId: string;
	environmentName: string;
}

export function SecretsPanel({ environmentId, environmentName }: SecretsPanelProps) {
	const can = useCan();
	const trpc = useTRPC();
	const client = useTRPCClient();
	const invalidate = useInvalidateSecrets();
	const { query, items } = useEnvironmentSecrets(environmentId);
	const [creating, setCreating] = useState(false);
	const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
	const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null);
	const remove = useMutation(trpc.secret.delete.mutationOptions());

	const canCreate = can("secret:create");
	const canUpdate = can("secret:update");
	const canDelete = can("secret:delete");
	const canReveal = can("secret:reveal");

	const createButton = canCreate ? (
		<Button
			variant="tint"
			onClick={() => setCreating(true)}
			leadingIcon={<Plus className="size-4" weight="bold" />}
		>
			New secret
		</Button>
	) : null;

	let body: ReactNode;
	if (query.isPending) {
		body = (
			<div className="flex flex-col gap-3" aria-busy="true">
				{["a", "b", "c"].map((k) => (
					<Skeleton key={k} className="h-12 w-full" />
				))}
			</div>
		);
	} else if (query.isError) {
		body = (
			<ErrorState
				title="Could not load secrets"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isRefetching}
			/>
		);
	} else if (items.length === 0) {
		body = (
			<EmptyState
				icon={LockKey}
				tone="environment"
				title={`No secrets in ${environmentName}`}
				description="Secrets hold passwords, tokens and keys. Services receive them as environment variables at deploy time, and only people with reveal permission can read a value back."
				actions={createButton}
			/>
		);
	} else {
		body = (
			<ul className="divide-y rounded-lg border">
				{items.map((s) => (
					<li
						key={s.id}
						className="grid gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)_auto] md:items-center"
					>
						<div className="min-w-0">
							<p className="num truncate text-[13px] text-fg">{s.name}</p>
							<p className="mt-0.5 text-xs text-muted">Updated {relativeTime(s.updatedAt)}</p>
						</div>
						{canReveal ? (
							<SecretReveal
								name={s.name}
								onReveal={async () => (await client.secret.reveal.mutate({ id: s.id })).value}
							/>
						) : (
							<Tooltip content="Revealing values needs the secret:reveal permission">
								<span className="num flex h-8 items-center gap-2 rounded-md border border-line bg-surface-1 px-2.5 text-[13px] text-faint">
									<LockKey aria-hidden className="size-4" />
									<span aria-hidden>{"\u2022".repeat(20)}</span>
									<span className="sr-only">
										Hidden. Revealing needs the secret:reveal permission.
									</span>
								</span>
							</Tooltip>
						)}
						<div className="flex items-center justify-end gap-1">
							{canUpdate ? (
								<IconButton
									label={`Update ${s.name}`}
									icon={<PencilSimple />}
									size="sm"
									onClick={() => setEditing({ id: s.id, name: s.name })}
								/>
							) : null}
							{canDelete ? (
								<IconButton
									label={`Delete ${s.name}`}
									icon={<Trash />}
									size="sm"
									className="hover:text-danger"
									onClick={() => setDeleting({ id: s.id, name: s.name })}
								/>
							) : null}
						</div>
					</li>
				))}
			</ul>
		);
	}

	return (
		<section aria-label="Secrets" data-tone="environment" className="flex flex-col gap-4">
			{items.length > 0 ? (
				<div className="flex items-center justify-between gap-3">
					<p className="text-[13px] text-muted">
						<span className="num text-fg">{items.length}</span> secret
						{items.length === 1 ? "" : "s"} in {environmentName}
					</p>
					{createButton}
				</div>
			) : null}
			{body}

			<CreateSecretDialog
				open={creating}
				onOpenChange={setCreating}
				environmentId={environmentId}
				environmentName={environmentName}
			/>
			<UpdateSecretDialog secret={editing} onOpenChange={(o) => !o && setEditing(null)} />
			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.name ?? "secret"}?`}
				description="Services that still reference this secret block the deletion. Removing it cannot be undone."
				confirmLabel="Delete secret"
				tone="danger"
				requireText={deleting?.name}
				onConfirm={async () => {
					if (!deleting) return;
					try {
						await remove.mutateAsync({ id: deleting.id });
						void invalidate();
						toast.success("Secret deleted", { description: deleting.name });
					} catch (e) {
						toast.error("Could not delete the secret", { description: apiError(e).message });
					}
				}}
			/>
		</section>
	);
}
