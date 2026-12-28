import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DnsFixResult } from "@wcws/shared";
import { useMemo, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { isActiveStatus } from "@/features/deployments/deployment-model";
import { useCan } from "@/features/org/use-me";
import { ServiceActions, ServiceLiveStatus } from "@/features/runtime/ServiceActions";
import { useServiceStatus } from "@/features/runtime/use-service-status";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Breadcrumbs } from "@/ui/breadcrumbs";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { SectionTabList } from "@/ui/section-tabs";
import { Skeleton } from "@/ui/skeleton";
import { Tabs, TabsContent } from "@/ui/tabs";
import { toast } from "@/ui/toast";
import { CloneServiceButton } from "./CloneServiceDialog";
import { type EditorEnv, EditorProvider, IssuesProvider } from "./form-kit";
import { ScanFixBadge } from "./image-scan";
import { ImageUpdateBadge } from "./image-update";
import {
	apiErrorToIssues,
	errorsOnly,
	type FieldIssue,
	groupIssues,
	type RecordRows,
} from "./issues";
import { SaveChangesDialog } from "./SaveChangesDialog";
import {
	markWritten,
	pendingSecretPaths,
	planSecretWrites,
	secretWriteEntries,
} from "./secret-refs";
import { sectionForPath, sectionsWithPaths } from "./sections/registry";
import type { ServiceTabContext } from "./service-context";
import { resolveTab, SERVICE_TABS } from "./service-tabs";
import { diffSpecs } from "./spec-diff";
import { buildSpec } from "./spec-form";
import { serviceTabBadges } from "./tab-badges";
import { UnsavedGuard } from "./UnsavedGuard";
import { useServiceDraft } from "./use-draft";
import { useMemberNames } from "./use-members";
import { useNodeOptions } from "./use-nodes";
import { usePreflight } from "./use-preflight";
import { useSecretWriter } from "./use-secret-writes";

const NO_ROWS: RecordRows = { env: [], buildArgs: [] };

function PageSkeleton() {
	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6" aria-busy="true">
			<Skeleton className="h-4 w-72" />
			<Skeleton className="h-9 w-64" />
			<Skeleton className="h-9 w-full max-w-xl" />
			<Skeleton className="h-64 w-full" />
		</div>
	);
}

export function ServicePage() {
	const { projectId = "", serviceId = "" } = useParams();
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const nodes = useNodeOptions();
	const memberName = useMemberNames();
	const [params, setParams] = useSearchParams();

	const service = useQuery(trpc.service.get.queryOptions({ id: serviceId }));
	const environmentId = service.data?.environmentId ?? "";
	const environment = useQuery({
		...trpc.environment.get.queryOptions({ id: environmentId }),
		enabled: environmentId !== "",
	});
	const project = useQuery(trpc.project.get.queryOptions({ id: projectId }));

	const draft = useServiceDraft(service.data);
	const form = draft?.form;
	const serviceName = service.data?.name ?? "";
	const built = useMemo(() => (form ? buildSpec(form, serviceName) : null), [form, serviceName]);
	const pendingSecrets = useMemo(() => (form ? pendingSecretPaths(form) : undefined), [form]);
	const canUpdate = can("service:update");
	const preflight = usePreflight({
		environmentId,
		serviceId,
		built: built ?? { ok: false, issues: [] },
		rows: form ?? NO_ROWS,
		enabled: draft !== null && canUpdate,
		pendingSecrets,
	});
	const writeSecrets = useSecretWriter(environmentId);
	const [storing, setStoring] = useState(false);

	const [saveOpen, setSaveOpen] = useState(false);
	const [saveIssues, setSaveIssues] = useState<FieldIssue[]>([]);
	const [saveMessage, setSaveMessage] = useState<string | null>(null);
	const [dnsNotes, setDnsNotes] = useState<DnsFixResult[]>([]);
	const update = useMutation(
		trpc.service.update.mutationOptions({
			onSuccess: (saved) => {
				draft?.commit();
				setDnsNotes(saved.dnsNotes);
				setSaveIssues([]);
				setSaveMessage(null);
				setSaveOpen(false);
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				toast.success("Revision saved", {
					description: saved.currentRevision ? `Revision #${saved.currentRevision}` : undefined,
				});
			},
			onError: (e) => {
				const info = apiError(e);
				const issues = draft ? apiErrorToIssues(info, draft.form) : [];
				setSaveIssues(issues.filter((i) => i.path !== ""));
				setSaveMessage(info.message);
			},
		}),
	);

	const issues = useMemo(
		() => [...(built && !built.ok ? built.issues : []), ...preflight.issues, ...saveIssues],
		[built, preflight.issues, saveIssues],
	);
	const issueMap = useMemo(() => groupIssues(issues), [issues]);

	const skipGuard = useRef(false);
	const wwwTouched = useRef(false);
	const dirty = draft?.dirty === true;
	const status = useServiceStatus(serviceId);
	const deploying = status.data?.latestDeployment
		? isActiveStatus(status.data.latestDeployment.status)
		: false;

	if (service.data === undefined || !draft || !built) {
		if (service.isError) {
			return (
				<div className="mx-auto w-full max-w-[1400px]">
					<ErrorState
						title="Could not open this service"
						description="It may have been deleted, or it belongs to another organization."
						error={service.error}
						onRetry={() => void service.refetch()}
						retrying={service.isRefetching}
						actions={
							<Button asChild variant="outline">
								<Link to={`/projects/${projectId}`}>Back to project</Link>
							</Button>
						}
					/>
				</div>
			);
		}
		return <PageSkeleton />;
	}

	const data = service.data;
	// A managed database has its own page with Import data, Terminal and Backups; every link that lands here follows.
	if (data.kind === "database") return <Navigate to={`/databases/${data.id}`} replace />;
	const badges = serviceTabBadges({
		domains: data.spec.domains.length,
		environmentEntries:
			Object.keys(data.spec.env).length +
			data.spec.secretEnv.length +
			(data.spec.databaseLinks ?? []).length,
		issues,
		dirty: dirty && canUpdate,
		deploying,
	});
	const tab = resolveTab(params.get("tab"));
	const openTab = (id: string) => {
		const copy = new URLSearchParams(params);
		if (id === SERVICE_TABS[0]?.id) copy.delete("tab");
		else copy.set("tab", id);
		setParams(copy, { replace: true });
	};
	const jumpToSection: ServiceTabContext["jumpToSection"] = (id) => {
		openTab("configuration");
		window.setTimeout(
			() =>
				document
					.getElementById(`cfg-${id}`)
					?.scrollIntoView({ behavior: "smooth", block: "start" }),
			80,
		);
	};

	const projectName = project.data?.name ?? "Project";
	const environmentName = environment.data?.name ?? "Environment";
	const readOnly = !canUpdate;
	const policy = { status: preflight.status, issues: [...preflight.issues, ...saveIssues] };

	const ctx: ServiceTabContext = {
		service: data,
		projectId,
		projectName,
		environmentName,
		draft,
		built,
		nodes,
		can,
		readOnly,
		policy,
		memberName,
		openTab,
		jumpToSection,
		onDeleted: () => {
			skipGuard.current = true;
			void navigate(
				`/projects/${projectId}${environmentId ? `?env=${encodeURIComponent(environmentId)}` : ""}`,
				{ replace: true },
			);
		},
	};
	const editor: EditorEnv = {
		environmentId,
		nodes,
		readOnly,
		canCreateSecret: can("secret:create"),
		serviceName: data.name,
		serviceId: data.id,
		wwwTouched,
		dnsNotes,
	};

	const secretWrites = planSecretWrites(draft.form, data.name);
	const specEntries = built.ok ? diffSpecs(data.spec, built.spec) : [];
	const entries = [...specEntries, ...secretWriteEntries(secretWrites)];
	const blockingIssues = errorsOnly(issues);
	const changedSections = built.ok ? sectionsWithPaths(entries.map((e) => e.section)).size : 0;

	/**
	 * Order matters: the secrets that new basic auth users and secret files point at are written first,
	 * because the control plane rejects a spec that references a secret that does not exist yet.
	 * Rows are marked stored as their secret lands, so a retry after a failure never writes twice.
	 */
	async function save(note: string) {
		const spec = built?.ok ? built.spec : null;
		if (!spec) return;
		setStoring(true);
		setSaveIssues([]);
		setSaveMessage(null);
		try {
			const outcome = await writeSecrets(secretWrites);
			if (outcome.written.length > 0) {
				draft?.updateForm((f) => markWritten(f, data.name, outcome.written));
			}
			if (outcome.failed) {
				const { write, message } = outcome.failed;
				setSaveIssues([{ path: write.path, message, severity: "error", origin: "api" }]);
				setSaveMessage(`Could not store ${write.label}: ${message}`);
				return;
			}
			if (specEntries.length === 0) {
				draft?.commit();
				setSaveOpen(false);
				toast.success("Secrets updated", { description: "They apply on the next deployment." });
				return;
			}
			update.mutate({ id: data.id, spec, note });
		} finally {
			setStoring(false);
		}
	}
	const firstBlocking = blockingIssues[0];

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<div className="flex flex-col gap-4">
				<Breadcrumbs
					items={[
						{ label: "Projects", to: "/projects" },
						{ label: projectName, to: `/projects/${projectId}` },
						{
							label: environmentName,
							to: `/projects/${projectId}${environmentId ? `?env=${encodeURIComponent(environmentId)}` : ""}`,
						},
						{ label: data.name },
					]}
				/>
				<PageHeader
					title={data.name}
					description={
						<span className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
							<ServiceLiveStatus serviceId={data.id} />
							{data.currentRevision !== null ? (
								<span className="num">Revision #{data.currentRevision}</span>
							) : null}
							<Badge size="sm">{data.kind}</Badge>
							<Badge size="sm" tone={data.spec.exposure === "public" ? "accent" : "neutral"}>
								{data.spec.exposure}
							</Badge>
							<ImageUpdateBadge update={data.imageUpdate} />
							<ScanFixBadge scan={data.imageScan} />
						</span>
					}
					actions={
						<>
							<ServiceActions
								serviceId={data.id}
								serviceName={data.name}
								hasUnsavedChanges={dirty && !readOnly}
								sourceType={data.spec.source.type}
								onOpenTerminal={() => openTab("terminal")}
							/>
							<CloneServiceButton service={data} />
						</>
					}
				/>
			</div>

			<IssuesProvider value={issueMap}>
				<EditorProvider value={editor}>
					<Tabs value={tab.id} onValueChange={openTab}>
						<SectionTabList
							label="Service sections"
							items={SERVICE_TABS.map((t) => {
								const badge = badges[t.id];
								return badge ? { id: t.id, badge } : { id: t.id };
							})}
						/>
						{SERVICE_TABS.map((t) => (
							<TabsContent key={t.id} value={t.id} className="pt-6">
								{t.render(ctx)}
							</TabsContent>
						))}
					</Tabs>
				</EditorProvider>
			</IssuesProvider>

			{dirty && !readOnly ? (
				<section
					aria-label="Unsaved changes"
					className="glass sticky bottom-4 z-30 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line-strong px-4 py-3 shadow-pop"
				>
					<div className="min-w-0 text-[13px]">
						<p className="font-medium text-fg">
							Unsaved changes
							{built.ok ? (
								<span className="ml-2 font-normal text-muted">
									<span className="num">{entries.length}</span> in{" "}
									<span className="num">{changedSections}</span>{" "}
									{changedSections === 1 ? "section" : "sections"}
								</span>
							) : null}
						</p>
						{firstBlocking ? (
							<p className="mt-0.5 truncate text-xs text-danger">
								{blockingIssues.length} to fix before saving: {firstBlocking.message}
							</p>
						) : null}
					</div>
					<div className="flex items-center gap-2">
						{firstBlocking && sectionForPath(firstBlocking.path) ? (
							<Button
								variant="ghost"
								onClick={() => {
									const section = sectionForPath(firstBlocking.path);
									if (section) jumpToSection(section);
								}}
							>
								Show
							</Button>
						) : null}
						<Button variant="ghost" onClick={draft.discard}>
							Discard
						</Button>
						<Button
							variant="primary"
							disabled={!built.ok || blockingIssues.length > 0 || entries.length === 0}
							onClick={() => {
								setSaveMessage(null);
								setSaveOpen(true);
							}}
						>
							Review and save
						</Button>
					</div>
				</section>
			) : null}

			<SaveChangesDialog
				open={saveOpen}
				onOpenChange={setSaveOpen}
				entries={entries}
				policy={policy}
				saving={update.isPending || storing}
				secretsOnly={specEntries.length === 0 && secretWrites.length > 0}
				error={saveMessage}
				onSave={(note) => void save(note)}
			/>

			<UnsavedGuard
				when={dirty && !readOnly}
				bypass={skipGuard}
				description="You edited this service's configuration and have not saved a revision. Leaving now loses those edits."
			/>
		</div>
	);
}
