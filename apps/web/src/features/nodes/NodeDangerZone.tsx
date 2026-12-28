import { Info, Prohibit, Trash } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { nodeInUseMessage } from "@wcws/shared";
import { type ReactNode, useId, useState } from "react";
import { useNavigate } from "react-router";
import { useBranding } from "@/features/branding/use-branding";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { toast } from "@/ui/toast";

function DangerRow({
	title,
	text,
	reason,
	reasonId,
	children,
}: {
	title: string;
	text: string;
	/** Why the action is unavailable, shown next to it because a disabled button cannot explain itself. */
	reason?: string | undefined;
	reasonId: string;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
			<div className="min-w-0">
				<h3 className="text-[13px] font-medium text-fg">{title}</h3>
				<p className="mt-1 max-w-[62ch] text-[13px] leading-relaxed text-muted">{text}</p>
				{reason ? (
					<p id={reasonId} className="mt-2 text-[13px] leading-relaxed text-warn">
						{reason}
					</p>
				) : null}
			</div>
			<div className="shrink-0 self-start sm:self-center">{children}</div>
		</div>
	);
}

/**
 * Revoke and Delete, kept out of the header on purpose: each one is a click away from an outage for a server that
 * runs real apps. Quiet until the section is hovered or focused, and both need the server's name typed.
 */
export function NodeDangerZone({
	node,
}: {
	node: { id: string; name: string; status: string; serviceCount: number };
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const { productName } = useBranding();
	const reasonId = useId();
	const [revoking, setRevoking] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const revoke = useMutation(trpc.node.revoke.mutationOptions());
	const remove = useMutation(trpc.node.delete.mutationOptions());
	if (!can("node:delete")) return null;

	const revoked = node.status === "revoked";
	const placed = node.serviceCount;
	const cannotManage = `${productName} can no longer deploy, restart or watch them until the server is enrolled again with a new token.`;
	const refresh = () => void queryClient.invalidateQueries(trpc.node.pathFilter());

	return (
		<section aria-label="Danger zone" className="group flex flex-col gap-4 border-t pt-8">
			<h2 className="text-[15px] font-medium tracking-tight text-fg transition-colors group-focus-within:text-danger group-hover:text-danger">
				Danger zone
			</h2>
			<p className="flex max-w-[70ch] items-start gap-2 text-[13px] leading-relaxed text-muted">
				<Info aria-hidden className="mt-0.5 size-4 shrink-0" />
				<span>
					This server runs your apps. {productName} needs it to deploy, restart and watch them.
				</span>
			</p>
			<div className="flex flex-col divide-y rounded-lg border transition-colors group-focus-within:border-danger/30 group-hover:border-danger/30">
				{revoked ? null : (
					<DangerRow
						title="Revoke this server"
						text={
							placed > 0
								? `Cuts the connection for good. The apps and databases on it keep running, but ${cannotManage}`
								: "Cuts the connection for good. Nothing runs here, and you can enroll the machine again with a new token."
						}
						reasonId={`${reasonId}-revoke`}
					>
						<Button
							variant="outline"
							className="transition-colors group-focus-within:border-danger/40 group-focus-within:text-danger group-hover:border-danger/40 group-hover:text-danger"
							leadingIcon={<Prohibit className="size-4" />}
							onClick={() => setRevoking(true)}
						>
							Revoke
						</Button>
					</DangerRow>
				)}
				<DangerRow
					title="Delete this server"
					text={`Removes it from ${productName} and disconnects its agent. Containers already on the machine are not touched.`}
					reason={placed > 0 ? nodeInUseMessage(placed) : undefined}
					reasonId={`${reasonId}-delete`}
				>
					<Button
						variant="outline"
						className="transition-colors group-focus-within:border-danger/40 group-focus-within:text-danger group-hover:border-danger/40 group-hover:text-danger"
						disabled={placed > 0}
						aria-describedby={placed > 0 ? `${reasonId}-delete` : undefined}
						leadingIcon={<Trash className="size-4" />}
						onClick={() => setDeleting(true)}
					>
						Delete
					</Button>
				</DangerRow>
			</div>

			<ConfirmDialog
				open={revoking}
				onOpenChange={setRevoking}
				title={`Revoke ${node.name}?`}
				description={
					<span className="flex flex-col gap-3">
						<span>
							The agent is disconnected now and its certificate is refused from here on. Enroll the
							machine again with a new token to bring it back.
						</span>
						{placed > 0 ? (
							<span
								role="alert"
								className="rounded-md border border-danger/30 bg-danger-soft/40 px-3 py-2 text-danger"
							>
								{placed === 1
									? "1 app or database runs on this server. "
									: `${placed} apps and databases run on this server. `}
								{`They keep running, but ${cannotManage}`}
							</span>
						) : null}
					</span>
				}
				confirmLabel="Revoke server"
				tone="danger"
				requireText={node.name}
				onConfirm={async () => {
					try {
						await revoke.mutateAsync({ id: node.id });
						refresh();
						toast.success("Server revoked", { description: node.name });
					} catch (e) {
						toast.error("Could not revoke the server", { description: apiError(e).message });
					}
				}}
			/>
			<ConfirmDialog
				open={deleting}
				onOpenChange={setDeleting}
				title={`Delete ${node.name}?`}
				description="Removes the server record and disconnects its agent. Containers already on the machine are not touched."
				confirmLabel="Delete server"
				tone="danger"
				requireText={node.name}
				onConfirm={async () => {
					try {
						await remove.mutateAsync({ id: node.id });
						refresh();
						toast.success("Server deleted", { description: node.name });
						void navigate("/nodes", { replace: true });
					} catch (e) {
						toast.error("Could not delete the server", { description: apiError(e).message });
					}
				}}
			/>
		</section>
	);
}
