import {
	ArrowsClockwise,
	ArrowsLeftRight,
	ArrowUUpLeft,
	Hammer,
	Play,
	RocketLaunch,
	Stop,
	Terminal,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { RollbackDialog } from "@/features/deployments/RollbackDialog";
import { useDeploymentEvents } from "@/features/deployments/use-deployment-events";
import { useCan } from "@/features/org/use-me";
import { MoveToNodeDialog } from "@/features/services/MoveToNodeDialog";
import { moveAvailability } from "@/features/services/move-model";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ConfirmDialog } from "@/ui/dialog";
import { StatusDot } from "@/ui/status-dot";
import { toast } from "@/ui/toast";
import { actionAvailability, actionStates, liveState } from "./service-status-model";
import { useServiceStatus } from "./use-service-status";

/** What the node and the engine say about the service right now, for the page header. */
export function ServiceLiveStatus({ serviceId }: { serviceId: string }) {
	const status = useServiceStatus(serviceId);
	if (!status.data) return null;
	const state = liveState(status.data);
	const deploymentId = status.data.latestDeployment?.id;
	return (
		<span className="inline-flex items-center gap-2" role="status">
			<StatusDot tone={state.tone} live={state.live} label={state.label} />
			<span className="text-fg">{state.label}</span>
			{state.detail ? <span className="text-muted">{state.detail}</span> : null}
			{state.live && deploymentId ? (
				<Link
					to={`/deployments/${deploymentId}`}
					className="rounded-xs text-accent underline-offset-4 hover:underline focus-ring"
				>
					Watch
				</Link>
			) : null}
		</span>
	);
}

type Confirm = "reload" | "stop" | "redeploy" | "rebuild" | null;

/**
 * Deploy, rebuild, reload, stop, start, terminal, move and rollback for one service. Every action stays on screen; one
 * that cannot run says why in its tooltip. Permissions only gate the controls, the API decides.
 */
export function ServiceActions({
	serviceId,
	serviceName,
	hasUnsavedChanges,
	sourceType,
	onOpenTerminal,
	database = false,
}: {
	serviceId: string;
	serviceName: string;
	/** The editor holds changes that are not a saved revision, so a deploy would not include them. */
	hasUnsavedChanges: boolean;
	sourceType: "image" | "git" | "upload";
	onOpenTerminal: () => void;
	/** A database keeps Deploy, Start or Stop, Reload and Terminal: it has nothing to build, move or roll back. */
	database?: boolean;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const status = useServiceStatus(serviceId);
	useDeploymentEvents({ serviceId });
	const [confirm, setConfirm] = useState<Confirm>(null);
	const [rollbackOpen, setRollbackOpen] = useState(false);
	const [moveOpen, setMoveOpen] = useState(false);
	const deploy = useMutation(trpc.service.deploy.mutationOptions());
	const restart = useMutation(trpc.service.restart.mutationOptions());
	const stop = useMutation(trpc.service.stop.mutationOptions());
	const start = useMutation(trpc.service.start.mutationOptions());

	const available = actionAvailability(status.data);
	const states = actionStates(status.data, {
		canDeploy: can("service:deploy"),
		canTerminal: can("terminal:exec"),
		sourceType,
	});
	const canDeploy = can("service:deploy");
	const move = moveAvailability(status.data);
	const currentNodeId = status.data?.node?.id;
	const refresh = () => {
		void queryClient.invalidateQueries(trpc.service.pathFilter());
		void queryClient.invalidateQueries(trpc.deployment.pathFilter());
	};
	const open = (deploymentId: string) => void navigate(`/deployments/${deploymentId}`);

	async function runDeploy(noCache: boolean) {
		try {
			const result = await deploy.mutateAsync({
				id: serviceId,
				...(noCache ? { noCache: true } : {}),
			});
			refresh();
			toast.success(
				result.deduped ? "Already queued" : noCache ? "Rebuild queued" : "Deployment queued",
				{ description: `${serviceName}, revision ${result.revision}` },
			);
			open(result.deploymentId);
		} catch (e) {
			toast.error(noCache ? "Could not rebuild" : "Could not deploy", {
				description: apiError(e).message,
			});
		}
	}

	async function runStart() {
		try {
			const result = await start.mutateAsync({ id: serviceId });
			refresh();
			toast.success("Starting service", { description: serviceName });
			open(result.deploymentId);
		} catch (e) {
			toast.error("Could not start the service", { description: apiError(e).message });
		}
	}

	const deployLabel =
		states.deploy.reason === "A deployment is in progress." ? "Deploying" : available.deploy.label;

	return (
		<>
			<Button
				variant="primary"
				loading={deploy.isPending}
				disabled={states.deploy.disabled}
				title={states.deploy.reason ?? "Deploy the saved configuration"}
				leadingIcon={<RocketLaunch className="size-4" />}
				onClick={() => (hasUnsavedChanges ? setConfirm("redeploy") : void runDeploy(false))}
			>
				{deployLabel}
			</Button>
			{database ? null : (
				<Button
					variant="outline"
					disabled={states.rebuild.disabled}
					title={states.rebuild.reason ?? "Deploy again and build without the layer cache"}
					leadingIcon={<Hammer className="size-4" />}
					onClick={() => (hasUnsavedChanges ? setConfirm("rebuild") : void runDeploy(true))}
				>
					Rebuild
				</Button>
			)}
			{states.showStart ? (
				<Button
					variant="outline"
					loading={start.isPending}
					disabled={states.start.disabled}
					title={states.start.reason ?? "Run the last deployed revision again"}
					leadingIcon={<Play className="size-4" />}
					onClick={() => void runStart()}
				>
					Start
				</Button>
			) : (
				<Button
					variant="outline"
					disabled={states.stop.disabled}
					title={states.stop.reason ?? "Stop the containers and take the service offline"}
					leadingIcon={<Stop className="size-4" />}
					onClick={() => setConfirm("stop")}
				>
					Stop
				</Button>
			)}
			<Button
				variant="outline"
				disabled={states.reload.disabled}
				title={states.reload.reason ?? "Restart the running containers without rebuilding"}
				leadingIcon={<ArrowsClockwise className="size-4" />}
				onClick={() => setConfirm("reload")}
			>
				Reload
			</Button>
			<Button
				variant="outline"
				disabled={states.terminal.disabled}
				title={
					states.terminal.reason ??
					(database
						? "Open the database's own client in the running container"
						: "Open a shell in the running container")
				}
				leadingIcon={<Terminal className="size-4" />}
				onClick={onOpenTerminal}
			>
				Terminal
			</Button>
			{!database && canDeploy && can("service:update") && currentNodeId ? (
				<Button
					variant="outline"
					disabled={!move.allowed}
					title={move.allowed ? undefined : move.reason}
					leadingIcon={<ArrowsLeftRight className="size-4" />}
					onClick={() => setMoveOpen(true)}
				>
					Move
				</Button>
			) : null}
			{!database && can("deployment:rollback") && available.rollback ? (
				<Button
					variant="outline"
					leadingIcon={<ArrowUUpLeft className="size-4" />}
					onClick={() => setRollbackOpen(true)}
				>
					Rollback
				</Button>
			) : null}

			<ConfirmDialog
				open={confirm === "reload"}
				onOpenChange={(o) => !o && setConfirm(null)}
				title={`Reload ${serviceName}?`}
				description="The running containers restart in place without a rebuild. Traffic to this service is interrupted until they are healthy again."
				confirmLabel="Reload"
				onConfirm={async () => {
					try {
						await restart.mutateAsync({ id: serviceId });
						refresh();
						toast.success("Reloading service", { description: serviceName });
					} catch (e) {
						toast.error("Could not reload the service", { description: apiError(e).message });
					}
				}}
			/>
			<ConfirmDialog
				open={confirm === "stop"}
				onOpenChange={(o) => !o && setConfirm(null)}
				title={`Stop ${serviceName}?`}
				description="Containers are stopped and the service goes offline. Volumes and configuration are kept, and Start brings it back."
				confirmLabel="Stop service"
				tone="danger"
				onConfirm={async () => {
					try {
						await stop.mutateAsync({ id: serviceId });
						refresh();
						toast.success("Service stopped", { description: serviceName });
					} catch (e) {
						toast.error("Could not stop the service", { description: apiError(e).message });
					}
				}}
			/>
			<ConfirmDialog
				open={confirm === "redeploy" || confirm === "rebuild"}
				onOpenChange={(o) => !o && setConfirm(null)}
				title="Deploy without your unsaved changes?"
				description="A deployment uses the last saved revision. The edits in the configuration tab are not saved yet, so they will not be part of it. Review and save them first if they should be."
				confirmLabel="Deploy saved revision"
				onConfirm={() => runDeploy(confirm === "rebuild")}
			/>
			{currentNodeId ? (
				<MoveToNodeDialog
					serviceId={serviceId}
					serviceName={serviceName}
					currentNodeId={currentNodeId}
					open={moveOpen}
					onOpenChange={setMoveOpen}
					onStarted={open}
				/>
			) : null}
			<RollbackDialog
				serviceId={serviceId}
				serviceName={serviceName}
				open={rollbackOpen}
				onOpenChange={setRollbackOpen}
				onStarted={open}
			/>
		</>
	);
}
