import { IdentificationCard } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { FormAlert, formatRelative, SettingsBlock } from "@/features/org/shared-ui";
import { linkedLabel } from "@/features/sso/sso-admin-model";
import { ssoStartUrl } from "@/features/sso/sso-model";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";

const NEXT = "/settings/security";

/**
 * The single sign-on providers of the person's organizations and which of them are linked to this account. Hidden
 * while the organization has no provider, so an instance without single sign-on shows nothing new.
 */
export function LinkedAccountsBlock() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [params] = useSearchParams();
	const [removing, setRemoving] = useState<{ providerId: string; name: string } | null>(null);
	const identities = useQuery(trpc.sso.myIdentities.queryOptions());
	const unlink = useMutation(
		trpc.sso.unlink.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.sso.myIdentities.pathFilter());
				toast.success("Provider unlinked");
			},
		}),
	);

	if (identities.isPending) {
		return (
			<SettingsBlock title="Linked accounts" description="Identity providers you can sign in with.">
				<Skeleton className="h-16 w-full" />
			</SettingsBlock>
		);
	}
	if (identities.isError) {
		return (
			<SettingsBlock title="Linked accounts" description="Identity providers you can sign in with.">
				<ErrorState
					title="Could not load linked accounts"
					error={identities.error}
					onRetry={() => void identities.refetch()}
				/>
			</SettingsBlock>
		);
	}
	const { items, canUnlink } = identities.data;
	if (items.length === 0) return null;

	return (
		<SettingsBlock
			title="Linked accounts"
			description="Identity providers you can sign in with. Linking connects your existing account to the provider, so it signs you in to this account instead of creating a new one."
		>
			<div className="flex flex-col gap-3">
				{params.get("sso") === "linked" ? (
					<FormAlert tone="success">The provider is linked to your account.</FormAlert>
				) : null}
				<ul className="divide-y divide-line rounded-lg border" aria-label="Linked accounts">
					{items.map((p) => (
						<li
							key={p.providerId}
							className="flex items-center justify-between gap-3 px-3.5 py-2.5"
						>
							<div className="flex min-w-0 items-center gap-3">
								<IdentificationCard aria-hidden className="size-4 shrink-0 text-faint" />
								<div className="min-w-0">
									<p className="truncate text-[13px] font-medium text-fg">{p.name}</p>
									<p className="num text-xs text-muted">
										{linkedLabel(p)}
										{p.lastLoginAt ? `, last sign-in ${formatRelative(p.lastLoginAt)}` : ""}
									</p>
								</div>
							</div>
							{p.linked ? (
								<Button
									size="sm"
									variant="outline"
									disabled={!canUnlink}
									title={canUnlink ? undefined : "Add a passkey first: this is your only way in."}
									onClick={() => setRemoving({ providerId: p.providerId, name: p.name })}
								>
									Unlink
								</Button>
							) : (
								<Button asChild size="sm" variant="outline">
									<a href={ssoStartUrl(p.providerId, NEXT, "link")}>Link account</a>
								</Button>
							)}
						</li>
					))}
				</ul>
				{canUnlink ? null : (
					<p className="text-xs text-muted">
						A provider cannot be unlinked while it is your only way to sign in. Add a passkey first.
					</p>
				)}
			</div>
			<ConfirmAction
				open={removing !== null}
				onOpenChange={(o) => !o && setRemoving(null)}
				tone="default"
				title={`Unlink ${removing?.name ?? "provider"}?`}
				description="You will no longer be able to sign in with it until you link it again. Your account and its access stay as they are."
				confirmLabel="Unlink"
				onConfirm={async () => {
					if (removing) await unlink.mutateAsync({ providerId: removing.providerId });
				}}
			/>
		</SettingsBlock>
	);
}
