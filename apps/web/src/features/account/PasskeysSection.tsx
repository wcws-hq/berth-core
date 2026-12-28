import { Fingerprint, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { authClient } from "@/auth/client";
import { FormAlert, formatDateTime } from "@/features/org/shared-ui";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { authCall } from "./auth-call";

const KEY = ["auth", "passkeys"] as const;

export function PasskeysSection() {
	const queryClient = useQueryClient();
	const supported = "PublicKeyCredential" in window;
	const [name, setName] = useState("");
	const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);

	const passkeys = useQuery({
		queryKey: KEY,
		queryFn: async () =>
			(await authCall(authClient.passkey.listUserPasskeys(), "Could not load passkeys.")) ?? [],
	});
	const add = useMutation({
		mutationFn: async (label: string) => {
			await authCall(
				authClient.passkey.addPasskey({ name: label }),
				"Could not register the passkey.",
			);
		},
		onSuccess: async () => {
			setName("");
			await queryClient.invalidateQueries({ queryKey: KEY });
			toast.success("Passkey added");
		},
	});
	const remove = useMutation({
		mutationFn: async (id: string) => {
			await authCall(authClient.passkey.deletePasskey({ id }), "Could not remove the passkey.");
		},
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: KEY });
			toast.success("Passkey removed");
		},
	});

	function submit(e: FormEvent) {
		e.preventDefault();
		add.mutate(name.trim() || "Passkey");
	}

	if (passkeys.isPending) return <Skeleton className="h-24 w-full" />;
	if (passkeys.isError) {
		return (
			<ErrorState
				title="Could not load passkeys"
				error={passkeys.error}
				onRetry={() => void passkeys.refetch()}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-4">
			{passkeys.data.length === 0 ? (
				<p className="text-[13px] text-muted">
					No passkeys yet. A passkey signs you in with your device, no password needed.
				</p>
			) : (
				<ul className="divide-y divide-line rounded-lg border" aria-label="Passkeys">
					{passkeys.data.map((p) => (
						<li key={p.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
							<div className="flex min-w-0 items-center gap-3">
								<Fingerprint aria-hidden className="size-4 shrink-0 text-faint" />
								<div className="min-w-0">
									<p className="truncate text-[13px] font-medium text-fg">
										{p.name || "Unnamed passkey"}
									</p>
									<p className="num text-xs text-muted">
										{p.createdAt
											? `Added ${formatDateTime(new Date(p.createdAt).toISOString())}`
											: "Added earlier"}
									</p>
								</div>
							</div>
							<IconButton
								label={`Remove passkey ${p.name || ""}`.trim()}
								icon={<Trash />}
								size="sm"
								onClick={() => setRemoving({ id: p.id, name: p.name || "this passkey" })}
							/>
						</li>
					))}
				</ul>
			)}
			{add.isError ? <FormAlert>{add.error.message}</FormAlert> : null}
			{supported ? (
				<form
					onSubmit={submit}
					className="flex max-w-md items-center gap-2"
					aria-label="Add passkey"
				>
					<Input
						aria-label="Passkey name"
						placeholder="Name, for example MacBook Touch ID"
						value={name}
						disabled={add.isPending}
						onChange={(e) => setName(e.target.value)}
					/>
					<Button
						type="submit"
						variant="outline"
						loading={add.isPending}
						loadingLabel="Waiting for your device"
					>
						Add passkey
					</Button>
				</form>
			) : (
				<p className="text-xs text-faint">This browser does not support passkeys.</p>
			)}
			<ConfirmDialog
				open={removing !== null}
				onOpenChange={(o) => !o && setRemoving(null)}
				title="Remove this passkey?"
				description={`${removing?.name ?? "It"} can no longer be used to sign in.`}
				confirmLabel="Remove passkey"
				tone="danger"
				onConfirm={async () => {
					if (!removing) return;
					try {
						await remove.mutateAsync(removing.id);
					} catch (e) {
						toast.error("Could not remove the passkey", {
							description: e instanceof Error ? e.message : undefined,
						});
					}
				}}
			/>
		</div>
	);
}
