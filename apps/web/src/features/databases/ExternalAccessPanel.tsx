import { ShieldWarning } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ConfirmDialog, Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { externalPortError } from "./database-model";

/** Shown wherever the port is about to open: an open database port is among the most common ways to get breached. */
const EXTERNAL_ACCESS_WARNING =
	"An open database port is one of the most common ways servers get breached. Anyone on the internet can try to log in, and bots do, all day. Turn this on only if you need it, keep the password strong, and close the port when you are done.";

/**
 * Off by default. Publishes the database port on the server's public interface, or takes it back. The API computes
 * whether it can be turned on (the organization policy) and says why not, so this works without settings access.
 */
export function ExternalAccessPanel({ databaseId }: { databaseId: string }) {
	const trpc = useTRPC();
	const can = useCan();
	const queryClient = useQueryClient();
	const access = useQuery(trpc.database.externalAccess.queryOptions({ id: databaseId }));
	const change = useMutation(trpc.database.setExternalAccess.mutationOptions());
	const [dialog, setDialog] = useState<"enable" | "disable" | null>(null);
	const [port, setPort] = useState("");
	const [error, setError] = useState<string | null>(null);

	if (access.isPending) return <Skeleton className="h-24 w-full" aria-busy="true" />;
	if (access.isError) {
		return (
			<ErrorState
				title="Could not load external access"
				error={access.error}
				onRetry={() => void access.refetch()}
				retrying={access.isFetching}
			/>
		);
	}
	const a = access.data;
	const mayChange = can("service:update");
	const blocked = !a.enabled && !a.canEnable;
	const switchDisabled = !mayChange || blocked || change.isPending;
	const portProblem = externalPortError(port);

	function refresh() {
		void queryClient.invalidateQueries(trpc.database.pathFilter());
		void queryClient.invalidateQueries(trpc.service.pathFilter());
	}

	async function apply(enabled: boolean) {
		setError(null);
		try {
			const result = await change.mutateAsync({
				id: databaseId,
				enabled,
				...(enabled ? { port: Number(port) } : {}),
			});
			refresh();
			setDialog(null);
			if (result.deployError) {
				toast.error("Saved, but the restart could not be queued", {
					description: result.deployError,
				});
			} else {
				toast.success(enabled ? "Opening the port" : "Closing the port", {
					description: "The database restarts to apply this.",
				});
			}
		} catch (e) {
			if (enabled) setError(apiError(e).message);
			else toast.error("Could not close the port", { description: apiError(e).message });
		}
	}

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-start justify-between gap-4">
				<div className="min-w-0">
					<p id="external-access-label" className="text-[13px] font-medium text-fg">
						Allow connections from the internet
					</p>
					<p className="mt-1 text-xs leading-relaxed text-muted">
						Off by default. Other services in this environment always reach the database by name,
						with or without this.
					</p>
				</div>
				<Switch
					aria-labelledby="external-access-label"
					checked={a.enabled}
					disabled={switchDisabled}
					onCheckedChange={(on) => {
						setError(null);
						if (on) {
							setPort(String(a.suggestedPort));
							setDialog("enable");
						} else setDialog("disable");
					}}
				/>
			</div>

			{blocked && a.disabledReason ? (
				<p role="note" className="text-xs leading-relaxed text-muted">
					{a.disabledReason}
				</p>
			) : null}
			{!mayChange && !blocked ? (
				<p role="note" className="text-xs leading-relaxed text-muted">
					Changing this needs the service:update permission.
				</p>
			) : null}

			{a.enabled ? (
				<>
					<dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-y-2 text-[13px]">
						<dt className="text-muted">External host</dt>
						<dd className="num text-fg">
							{a.host ?? (
								<span className="text-muted">Unknown. Use the address of {a.nodeName}.</span>
							)}
						</dd>
						<dt className="text-muted">External port</dt>
						<dd className="num text-fg">{a.port}</dd>
					</dl>
					<FormAlert tone="warn">{EXTERNAL_ACCESS_WARNING}</FormAlert>
				</>
			) : null}

			<Dialog open={dialog === "enable"} onOpenChange={(o) => !o && setDialog(null)}>
				<DialogContent
					title="Open the database port to the internet?"
					description={`The port ${a.containerPort} of this database is published on ${a.nodeName}, on all interfaces. The database restarts to apply it.`}
					size="md"
				>
					<div className="flex flex-col gap-4">
						<div className="flex gap-3 rounded-lg border border-warn/30 bg-warn-soft/30 px-4 py-3">
							<ShieldWarning aria-hidden className="mt-0.5 size-4 shrink-0 text-warn" />
							<p className="text-[13px] leading-relaxed text-muted">{EXTERNAL_ACCESS_WARNING}</p>
						</div>
						<Field
							label="External port"
							error={port === "" ? null : portProblem}
							helper={`Suggested from the ports Berth knows are in use on ${a.nodeName}. Berth only sees its own services, so another program on the server could still use the same port.`}
						>
							<Input
								inputMode="numeric"
								value={port}
								onChange={(e) => setPort(e.target.value)}
								autoComplete="off"
								mono
							/>
						</Field>
						{error ? <FormAlert>{error}</FormAlert> : null}
					</div>
					<DialogFooter>
						<DialogClose asChild>
							<Button variant="ghost">Cancel</Button>
						</DialogClose>
						<Button
							variant="danger"
							disabled={portProblem !== null}
							loading={change.isPending}
							onClick={() => void apply(true)}
						>
							Open the port
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={dialog === "disable"}
				onOpenChange={(o) => !o && setDialog(null)}
				title="Close the database port?"
				description="Connections from outside stop. Services in this environment keep working. The database restarts to apply it."
				confirmLabel="Close the port"
				onConfirm={() => apply(false)}
			/>
		</div>
	);
}
