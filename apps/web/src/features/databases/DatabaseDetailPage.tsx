import { ArrowLeft, Trash } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { DatabaseBackups } from "@/features/backups/DatabaseBackups";
import { RunStatusDot } from "@/features/backups/RunStatusDot";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { formatBytes } from "@/features/runtime/metrics-model";
import { ServiceActions } from "@/features/runtime/ServiceActions";
import { absoluteTime, relativeTime } from "@/features/services/format";
import { ImageScanPanel, ScanFixBadge } from "@/features/services/image-scan";
import { ImageUpdateBadge, ImageUpdatePanel } from "@/features/services/image-update";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { SectionTabList } from "@/ui/section-tabs";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";
import { Tabs, TabsContent } from "@/ui/tabs";
import { ConnectionPanel } from "./ConnectionPanel";
import { DatabaseTerminal } from "./DatabaseTerminal";
import { DeleteDatabaseDialog } from "./DeleteDatabaseDialog";
import {
	ENGINE_LABEL,
	formatMemory,
	formatVolume,
	STATUS_LABEL,
	STATUS_TONE,
	supportsBackups,
} from "./database-model";
import { ExternalAccessPanel } from "./ExternalAccessPanel";
import { ImportPanel } from "./ImportPanel";

const TABS = ["overview", "terminal", "backups", "dataImport"] as const;
type TabId = (typeof TABS)[number];
const isTab = (v: string | null): v is TabId => TABS.some((t) => t === v);

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="flex flex-col gap-1">
			<dt className="eyebrow">{label}</dt>
			<dd className="text-[13px] text-fg">{children}</dd>
		</div>
	);
}

function DetailSkeleton() {
	return (
		<div className="flex flex-col gap-6" aria-busy="true">
			<Skeleton className="h-4 w-32" />
			<Skeleton className="h-9 w-72" />
			<Skeleton className="h-9 w-64" />
			<Skeleton className="h-64 w-full" />
		</div>
	);
}

function Detail({ databaseId }: { databaseId: string }) {
	const trpc = useTRPC();
	const can = useCan();
	const navigate = useNavigate();
	const [params, setParams] = useSearchParams();
	const [deleting, setDeleting] = useState(false);
	const requested = params.get("tab");
	const tab: TabId = isTab(requested) ? requested : "overview";

	const service = useQuery(trpc.service.get.queryOptions({ id: databaseId }));
	const environmentId = service.data?.environmentId ?? "";
	const list = useQuery(
		trpc.database.list.queryOptions(
			{ environmentId, limit: 200 },
			{
				enabled: environmentId !== "",
				refetchInterval: (q) => {
					const own = q.state.data?.items.find((d) => d.id === databaseId);
					return own?.status === "deploying" || own?.lastBackup?.status === "running"
						? 3000
						: false;
				},
			},
		),
	);

	if (service.isPending || (environmentId !== "" && list.isPending)) return <DetailSkeleton />;
	const failure = service.error ?? list.error;
	if (failure) {
		const missing = failure instanceof TRPCClientError && failure.data?.code === "NOT_FOUND";
		return missing ? (
			<EmptyState
				icon={ArrowLeft}
				title="That database does not exist"
				description="It may have been deleted."
				actions={
					<Button asChild variant="outline">
						<Link to="/databases">Back to databases</Link>
					</Button>
				}
			/>
		) : (
			<ErrorState
				title="Could not load this database"
				error={failure}
				onRetry={() => {
					void service.refetch();
					void list.refetch();
				}}
			/>
		);
	}
	const db = list.data?.items.find((d) => d.id === databaseId);
	if (!db) {
		return (
			<EmptyState
				icon={ArrowLeft}
				title="This service is not a database"
				description="Open it from Projects instead."
				actions={
					<Button asChild variant="outline">
						<Link to="/databases">Back to databases</Link>
					</Button>
				}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-6">
			<div className="flex flex-col gap-4 border-b pb-6">
				<Link
					to="/databases"
					className="inline-flex w-fit items-center gap-1.5 rounded text-[13px] text-muted transition-colors hover:text-fg focus-ring"
				>
					<ArrowLeft aria-hidden className="size-3.5" />
					All databases
				</Link>
				<div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
					<div className="min-w-0">
						<div className="flex flex-wrap items-center gap-3">
							<h1 className="num text-[1.625rem] leading-tight font-semibold tracking-tight text-fg">
								{db.name}
							</h1>
							<Badge>
								{ENGINE_LABEL[db.engine]} <span className="num">{db.version}</span>
							</Badge>
							<span className="inline-flex items-center gap-2 text-[13px] text-fg">
								<StatusDot
									tone={STATUS_TONE[db.status]}
									live={db.status === "deploying"}
									label={STATUS_LABEL[db.status]}
								/>
								{STATUS_LABEL[db.status]}
							</span>
							<ImageUpdateBadge update={db.imageUpdate} />
							<ScanFixBadge scan={db.imageScan} />
						</div>
						<p className="mt-1.5 text-[13px] text-muted">
							{db.projectName} / {db.environmentName}
						</p>
					</div>
					<div className="flex shrink-0 flex-wrap items-center gap-2">
						<ServiceActions
							serviceId={db.id}
							serviceName={db.name}
							hasUnsavedChanges={false}
							sourceType="image"
							database
							onOpenTerminal={() => setParams({ tab: "terminal", open: "1" }, { replace: true })}
						/>
						{can("service:delete") ? (
							<Button
								variant="danger"
								leadingIcon={<Trash className="size-4" />}
								onClick={() => setDeleting(true)}
							>
								Delete
							</Button>
						) : null}
					</div>
				</div>
			</div>

			<Tabs
				value={tab}
				onValueChange={(next) =>
					setParams(next === "overview" ? {} : { tab: next }, { replace: true })
				}
			>
				<SectionTabList
					label="Database sections"
					items={[{ id: "overview" }, { id: "terminal" }, { id: "backups" }, { id: "dataImport" }]}
				/>
				<TabsContent value="overview" className="pt-6">
					<div className="mb-8 flex flex-col gap-3">
						<ImageUpdatePanel
							serviceId={db.id}
							serviceName={db.name}
							kind="database"
							update={db.imageUpdate}
						/>
						{service.data ? (
							<ImageScanPanel serviceId={db.id} scan={service.data.imageScan} />
						) : null}
					</div>
					<div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
						<div className="flex flex-col gap-10">
							<section className="flex flex-col gap-4">
								<h2 className="text-[14px] font-medium tracking-tight text-fg">Connection</h2>
								<ConnectionPanel databaseId={db.id} databaseName={db.name} />
							</section>
							<section className="flex flex-col gap-4">
								<h2 className="text-[14px] font-medium tracking-tight text-fg">External access</h2>
								<ExternalAccessPanel databaseId={db.id} />
							</section>
						</div>
						<section className="flex flex-col gap-4">
							<h2 className="text-[14px] font-medium tracking-tight text-fg">Details</h2>
							<dl className="grid grid-cols-2 gap-x-6 gap-y-4">
								<Fact label="Volume">
									<span className="num">{formatVolume(db.sizeGiB)}</span>
								</Fact>
								<Fact label="Memory">
									<span className="num">{formatMemory(db.memoryMiB)}</span>
								</Fact>
								<Fact label="Created">
									<span title={absoluteTime(db.createdAt)}>{relativeTime(db.createdAt)}</span>
								</Fact>
								<Fact label="Desired state">
									<span className="capitalize">{db.desiredState}</span>
								</Fact>
								<Fact label="Last backup">
									{!supportsBackups(db.engine) ? (
										<span className="text-muted">Not supported</span>
									) : db.lastBackup ? (
										<span className="inline-flex items-center gap-2">
											<RunStatusDot status={db.lastBackup.status} />
											<span className="num">
												{relativeTime(db.lastBackup.finishedAt ?? db.lastBackup.startedAt)}
											</span>
											{db.lastBackup.sizeBytes === null ? null : (
												<span className="num text-xs text-faint">
													{formatBytes(db.lastBackup.sizeBytes)}
												</span>
											)}
										</span>
									) : (
										<span className="text-muted">Never</span>
									)}
								</Fact>
								<Fact label="Last good backup">
									{db.lastSuccessfulBackupAt ? (
										<span title={absoluteTime(db.lastSuccessfulBackupAt)}>
											{relativeTime(db.lastSuccessfulBackupAt)}
										</span>
									) : (
										<span className="text-muted">None</span>
									)}
								</Fact>
							</dl>
							{db.status === "failed" && db.latestDeployment ? (
								<p className="text-xs leading-relaxed text-danger">
									The latest deployment ended {db.latestDeployment.status}. Open the service to read
									its logs.
								</p>
							) : null}
						</section>
					</div>
				</TabsContent>
				<TabsContent value="terminal" className="pt-6">
					<DatabaseTerminal
						databaseId={db.id}
						engine={db.engine}
						autoOpen={params.get("open") === "1"}
					/>
				</TabsContent>
				<TabsContent value="backups" className="pt-6">
					<RequirePermission permission="backup:read">
						<DatabaseBackups database={{ id: db.id, name: db.name, engine: db.engine }} />
					</RequirePermission>
				</TabsContent>
				<TabsContent value="dataImport" className="pt-6">
					<ImportPanel databaseId={db.id} databaseName={db.databaseName} engine={db.engine} />
				</TabsContent>
			</Tabs>

			<DeleteDatabaseDialog
				database={{ id: db.id, name: db.name }}
				open={deleting}
				onOpenChange={setDeleting}
				onDeleted={() => void navigate("/databases", { replace: true })}
			/>
		</div>
	);
}

export function DatabaseDetailPage() {
	const { databaseId = "" } = useParams();
	return (
		<RequirePermission permission="service:read">
			<div className="mx-auto w-full max-w-[1200px]">
				<Detail databaseId={databaseId} />
			</div>
		</RequirePermission>
	);
}
