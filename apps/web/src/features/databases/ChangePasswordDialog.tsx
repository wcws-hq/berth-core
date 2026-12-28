import { KeyReturn } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { toast } from "@/ui/toast";
import { redeployNote } from "./database-model";

/**
 * Changes the database password: inside the running database first, then in the secret store. Apps that link to the
 * database read the stored value when they deploy, so the dialog says so and offers to redeploy them.
 */
export function ChangePasswordDialog({
	databaseId,
	databaseName,
	open,
	onOpenChange,
}: {
	databaseId: string;
	databaseName: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const trpc = useTRPC();
	const can = useCan();
	const queryClient = useQueryClient();
	const rotate = useMutation(trpc.database.rotatePassword.mutationOptions());
	const deploy = useMutation(trpc.service.deploy.mutationOptions());
	const linked = useQuery(
		trpc.database.linkedApps.queryOptions({ id: databaseId }, { enabled: open }),
	);
	const [error, setError] = useState<string | null>(null);
	const [redeploying, setRedeploying] = useState(false);
	const done = rotate.data;
	const apps = linked.data ?? [];

	function close(next: boolean) {
		onOpenChange(next);
		if (!next) {
			rotate.reset();
			setError(null);
		}
	}

	async function change() {
		setError(null);
		try {
			await rotate.mutateAsync({ id: databaseId });
			void queryClient.invalidateQueries(trpc.database.pathFilter());
			void queryClient.invalidateQueries(trpc.deployment.pathFilter());
		} catch (e) {
			setError(apiError(e).message);
		}
	}

	async function redeployApps() {
		setRedeploying(true);
		let failed = 0;
		for (const app of apps) {
			try {
				await deploy.mutateAsync({ id: app.id });
			} catch {
				failed++;
			}
		}
		setRedeploying(false);
		void queryClient.invalidateQueries(trpc.deployment.pathFilter());
		if (failed === 0)
			toast.success(`Redeploying ${apps.length} linked ${apps.length === 1 ? "app" : "apps"}`);
		else
			toast.error(`${failed} of ${apps.length} apps could not be redeployed`, {
				description: "Open them and deploy again.",
			});
	}

	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent
				title={done ? "Password changed" : `Change the password of ${databaseName}?`}
				description={
					done
						? "The database and the stored secret now hold the new password."
						: "Berth generates a new password and sets it inside the running database, then stores it. Linked apps pick the new value at their next deploy; until then they keep the old one and cannot connect."
				}
				size="md"
			>
				<div className="flex flex-col gap-4">
					{done ? (
						<p className="text-[13px] leading-relaxed text-muted">{redeployNote(done.redeploy)}</p>
					) : (
						<p className="text-[13px] leading-relaxed text-muted">
							Nothing changes unless the database accepts the new password. If it refuses, the
							stored password stays as it is.
						</p>
					)}
					{error ? <FormAlert>{error}</FormAlert> : null}
					{linked.isSuccess && apps.length > 0 ? (
						<div className="flex flex-col gap-2">
							<p className="text-xs font-medium text-muted">
								{apps.length === 1 ? "1 linked app" : `${apps.length} linked apps`}
							</p>
							<ul className="flex flex-col gap-1 text-[13px] text-fg">
								{apps.map((app) => (
									<li key={app.id} className="num">
										{app.name}
									</li>
								))}
							</ul>
							{done && can("service:deploy") ? (
								<Button
									variant="outline"
									loading={redeploying}
									onClick={() => void redeployApps()}
									className="self-start"
								>
									Redeploy linked apps
								</Button>
							) : null}
						</div>
					) : null}
				</div>
				<DialogFooter>
					{done ? (
						<DialogClose asChild>
							<Button variant="primary">Done</Button>
						</DialogClose>
					) : (
						<>
							<DialogClose asChild>
								<Button variant="ghost">Cancel</Button>
							</DialogClose>
							<Button
								variant="primary"
								loading={rotate.isPending}
								loadingLabel="Changing"
								leadingIcon={<KeyReturn className="size-4" />}
								onClick={() => void change()}
							>
								Change password
							</Button>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
