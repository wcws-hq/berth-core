import { ShieldCheck } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { RevealedValue } from "@/features/integrations/RevealedValue";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { absoluteTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { ErrorState } from "@/ui/error-state";
import { Skeleton } from "@/ui/skeleton";

/** The organization's backup encryption key: public half always, private half only through an audited reveal. */
export function KeyPanel() {
	const trpc = useTRPC();
	const can = useCan();
	const key = useQuery(trpc.backup.key.get.queryOptions());
	const reveal = useMutation(trpc.backup.key.reveal.mutationOptions());
	const { reset } = reveal;
	const hide = useCallback(() => reset(), [reset]);

	if (key.isPending) return <Skeleton className="h-32 w-full" />;
	if (key.isError) {
		return (
			<ErrorState
				title="Could not load the backup key"
				error={key.error}
				onRetry={() => void key.refetch()}
			/>
		);
	}
	if (!key.data.exists) {
		return (
			<p className="max-w-[60ch] text-[13px] leading-relaxed text-muted">
				No key yet. It is generated when the first backup runs, and every backup is encrypted to it
				before leaving the node.
			</p>
		);
	}

	return (
		<div className="flex max-w-2xl flex-col gap-5">
			<p className="text-[13px] leading-relaxed text-muted">
				Every backup is encrypted with this key before it leaves the node, so a stolen destination
				bucket reveals nothing. The private half restores a backup without this control plane.
				Anyone holding it can read every backup of the organization.
			</p>
			<div className="flex flex-col gap-1.5">
				<span className="text-xs font-medium text-muted">
					Public key{key.data.createdAt ? ` (created ${absoluteTime(key.data.createdAt)})` : ""}
				</span>
				<div className="flex min-h-8 items-start justify-between gap-2 rounded-md border border-line-strong bg-surface-1 py-1.5 pr-1 pl-2.5">
					<span className="num min-w-0 flex-1 text-[13px] leading-5 break-all text-fg">
						{key.data.recipient}
					</span>
					{key.data.recipient ? (
						<CopyButton value={key.data.recipient} label="Copy public key" />
					) : null}
				</div>
			</div>
			<div className="flex flex-col gap-1.5">
				<span className="text-xs font-medium text-muted">Private key</span>
				{reveal.data ? (
					<>
						<RevealedValue label="Private key" value={reveal.data.identity} onHide={hide} />
						<p className="text-xs text-faint">
							Hidden again after 30 seconds. This reveal was written to the audit log.
						</p>
					</>
				) : can("secret:reveal") ? (
					<div className="flex flex-col items-start gap-2">
						{reveal.isError ? <FormAlert>{apiError(reveal.error).message}</FormAlert> : null}
						<Button
							variant="outline"
							loading={reveal.isPending}
							loadingLabel="Revealing"
							leadingIcon={<ShieldCheck className="size-4" />}
							onClick={() => reveal.mutate()}
						>
							Reveal private key
						</Button>
						<p className="text-xs text-faint">Revealing it is audited.</p>
					</div>
				) : (
					<p className="text-xs text-faint">
						Revealing the private key needs the secret:reveal permission.
					</p>
				)}
			</div>
		</div>
	);
}
