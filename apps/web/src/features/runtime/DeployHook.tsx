import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { ConfirmDialog } from "@/ui/dialog";
import { toast } from "@/ui/toast";
import { hookCurl, hookSummary } from "./deploy-hook-model";

/**
 * The deploy hook of a service: a secret URL that queues a deployment when called with POST. The URL is shown once,
 * right after it is made, and cannot be read again; regenerating replaces it.
 */
export function DeployHook({ serviceId }: { serviceId: string }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const info = useQuery(trpc.service.deployHookInfo.queryOptions({ id: serviceId }));
	const regenerate = useMutation(trpc.service.regenerateDeployHook.mutationOptions());
	const remove = useMutation(trpc.service.removeDeployHook.mutationOptions());
	const [revealed, setRevealed] = useState<string | null>(null);
	const [confirm, setConfirm] = useState<"regenerate" | "remove" | null>(null);
	const exists = info.data?.exists === true;
	const refresh = () =>
		void queryClient.invalidateQueries(trpc.service.deployHookInfo.pathFilter());

	async function make() {
		try {
			const made = await regenerate.mutateAsync({ id: serviceId });
			setRevealed(made.url);
			refresh();
			toast.success(exists ? "Deploy hook replaced" : "Deploy hook created");
		} catch (e) {
			toast.error("Could not make the deploy hook", { description: apiError(e).message });
		}
	}

	return (
		<section
			aria-label="Deploy hook"
			className="flex flex-col gap-3 rounded-lg border bg-surface-1 p-4"
		>
			<div>
				<h3 className="text-[13px] font-medium text-fg">Deploy hook</h3>
				<p className="mt-1 max-w-[62ch] text-xs text-muted">
					Any tool can deploy the saved configuration with a POST request to this URL. Add
					?noCache=1 to rebuild without the layer cache. Treat the URL like a password.
				</p>
			</div>
			<p className="text-xs text-muted" role="status">
				{hookSummary(info.data)}
			</p>
			{revealed ? (
				<div className="flex flex-col gap-2 rounded-md border border-line-strong p-3">
					<p className="text-xs text-warn">Copy it now. It is not shown again.</p>
					<div className="flex items-center gap-2">
						<code className="num min-w-0 flex-1 break-all text-xs text-fg">{revealed}</code>
						<CopyButton value={revealed} label="Copy hook URL" />
					</div>
					<div className="flex items-center gap-2">
						<code className="num min-w-0 flex-1 break-all text-xs text-muted">
							{hookCurl(revealed)}
						</code>
						<CopyButton value={hookCurl(revealed)} label="Copy curl command" />
					</div>
					<Button
						variant="ghost"
						size="sm"
						className="self-start"
						onClick={() => setRevealed(null)}
					>
						Hide
					</Button>
				</div>
			) : null}
			<div className="flex flex-wrap gap-2">
				<Button
					variant={exists ? "outline" : "primary"}
					size="sm"
					loading={regenerate.isPending}
					onClick={() => (exists ? setConfirm("regenerate") : void make())}
				>
					{exists ? "Regenerate" : "Create deploy hook"}
				</Button>
				{exists ? (
					<Button variant="outline" size="sm" onClick={() => setConfirm("remove")}>
						Remove
					</Button>
				) : null}
			</div>
			<ConfirmDialog
				open={confirm === "regenerate"}
				onOpenChange={(o) => !o && setConfirm(null)}
				title="Regenerate the deploy hook?"
				description="The current URL stops working at once. Update every tool that uses it."
				confirmLabel="Regenerate"
				onConfirm={make}
			/>
			<ConfirmDialog
				open={confirm === "remove"}
				onOpenChange={(o) => !o && setConfirm(null)}
				title="Remove the deploy hook?"
				description="The URL stops working and cannot be restored. You can make a new one later."
				confirmLabel="Remove hook"
				tone="danger"
				onConfirm={async () => {
					try {
						await remove.mutateAsync({ id: serviceId });
						setRevealed(null);
						refresh();
						toast.success("Deploy hook removed");
					} catch (e) {
						toast.error("Could not remove the deploy hook", { description: apiError(e).message });
					}
				}}
			/>
		</section>
	);
}
