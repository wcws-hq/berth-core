import {
	CheckCircle,
	CloudArrowUp,
	PencilSimple,
	Plus,
	Trash,
	XCircle,
} from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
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
import { destinationSummary } from "./backup-model";
import { DestinationDialog, type DestinationRow } from "./DestinationDialog";
import { useDestinations } from "./use-backup-options";

type Outcome = { ok: boolean; message: string; node: string; latencyMs: number | null };

export function DestinationsPanel() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const destinations = useDestinations();
	const [dialog, setDialog] = useState<{ destination?: DestinationRow } | null>(null);
	const [deleting, setDeleting] = useState<DestinationRow | null>(null);
	const [force, setForce] = useState(false);
	const [outcomes, setOutcomes] = useState<Record<string, Outcome | "pending">>({});

	const test = useMutation(trpc.backup.destination.test.mutationOptions());
	const remove = useMutation(trpc.backup.destination.delete.mutationOptions());

	async function runTest(d: DestinationRow) {
		setOutcomes((o) => ({ ...o, [d.id]: "pending" }));
		try {
			const r = await test.mutateAsync({ id: d.id });
			setOutcomes((o) => ({
				...o,
				[d.id]: { ok: r.ok, message: r.message, node: r.nodeName, latencyMs: r.latencyMs },
			}));
		} catch (e) {
			setOutcomes((o) => ({
				...o,
				[d.id]: { ok: false, message: apiError(e).message, node: "", latencyMs: null },
			}));
		}
	}

	const add = can("backup:create") ? (
		<Button
			size="sm"
			variant="primary"
			leadingIcon={<Plus className="size-4" />}
			onClick={() => setDialog({})}
		>
			Add destination
		</Button>
	) : null;

	let body: React.ReactNode;
	if (destinations.isPending) body = <TableSkeleton rows={3} columns={5} />;
	else if (destinations.isError) {
		body = (
			<ErrorState
				title="Could not load destinations"
				error={destinations.error}
				onRetry={() => void destinations.refetch()}
			/>
		);
	} else if (destinations.items.length === 0) {
		body = (
			<EmptyState
				variant="inline"
				icon={CloudArrowUp}
				tone="network"
				title="No destinations yet"
				description="Backups are written to a folder on the node or to S3-compatible storage such as AWS S3, MinIO, Cloudflare R2 or Backblaze B2."
				actions={add}
			/>
		);
	} else {
		body = (
			<Table aria-label="Backup destinations">
				<TableHeader>
					<TableRow>
						<TableHead>Name</TableHead>
						<TableHead>Type</TableHead>
						<TableHead>Location</TableHead>
						<TableHead>Test</TableHead>
						<TableHead className="w-32">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{destinations.items.map((d) => {
						const outcome = outcomes[d.id];
						return (
							<TableRow key={d.id}>
								<TableCell className="font-medium">{d.name}</TableCell>
								<TableCell>
									<Badge>{d.kind === "local" ? "Local" : "S3"}</Badge>
								</TableCell>
								<TableCell
									mono
									className="max-w-[20rem] truncate text-muted"
									title={destinationSummary(d)}
								>
									{destinationSummary(d)}
								</TableCell>
								<TableCell>
									{outcome === "pending" ? (
										<span className="text-xs text-faint">Writing a test object...</span>
									) : outcome ? (
										<span
											title={outcome.ok ? `Tested from ${outcome.node}` : outcome.message}
											className={`inline-flex max-w-[18rem] items-center gap-1.5 text-xs ${outcome.ok ? "text-success" : "text-danger"}`}
										>
											{outcome.ok ? (
												<CheckCircle aria-hidden weight="fill" className="size-3.5 shrink-0" />
											) : (
												<XCircle aria-hidden weight="fill" className="size-3.5 shrink-0" />
											)}
											<span className="truncate">
												{outcome.ok
													? `Write, read and delete worked${outcome.latencyMs === null ? "" : ` (${outcome.latencyMs} ms)`}`
													: outcome.message}
											</span>
										</span>
									) : (
										<Badge size="sm">Not tested</Badge>
									)}
								</TableCell>
								<TableCell>
									<div className="flex items-center justify-end gap-0.5">
										{can("backup:update") ? (
											<>
												<Button
													size="sm"
													variant="ghost"
													disabled={outcome === "pending"}
													onClick={() => void runTest(d)}
												>
													Test
												</Button>
												<IconButton
													label={`Edit ${d.name}`}
													icon={<PencilSimple />}
													size="sm"
													onClick={() => setDialog({ destination: d })}
												/>
											</>
										) : null}
										{can("backup:delete") ? (
											<IconButton
												label={`Delete ${d.name}`}
												icon={<Trash />}
												size="sm"
												onClick={() => setDeleting(d)}
											/>
										) : null}
									</div>
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		);
	}

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-center justify-between gap-3">
				<p className="max-w-[60ch] text-[13px] text-muted">
					Where backups are stored. The test runs on a node: it writes, reads back and deletes a
					small object with the stored credentials.
				</p>
				{destinations.items.length > 0 ? add : null}
			</div>
			{body}
			{dialog ? (
				<DestinationDialog
					open
					onOpenChange={(o) => !o && setDialog(null)}
					{...(dialog.destination ? { destination: dialog.destination } : {})}
				/>
			) : null}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => {
					if (!o) {
						setDeleting(null);
						setForce(false);
					}
				}}
				title={`Delete ${deleting?.name ?? "destination"}?`}
				description="Schedules that still write to it block the deletion, and so do stored backups unless you confirm below. Stored backups can no longer be restored once the destination is gone."
				confirmLabel="Delete destination"
				onConfirm={async () => {
					if (!deleting) return;
					await remove.mutateAsync({ id: deleting.id, force });
					void queryClient.invalidateQueries(trpc.backup.destination.pathFilter());
					toast.success("Destination deleted");
				}}
			>
				<div className="flex items-start gap-2.5">
					<Checkbox
						id="force-destination-delete"
						checked={force}
						onCheckedChange={(v) => setForce(v === true)}
						className="mt-0.5"
					/>
					<label htmlFor="force-destination-delete" className="text-xs leading-relaxed text-muted">
						Delete it even though backups are stored there.
					</label>
				</div>
			</ConfirmAction>
		</div>
	);
}
