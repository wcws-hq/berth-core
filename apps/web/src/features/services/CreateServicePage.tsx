import { ArrowLeft, ArrowRight, Check, WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { slug as slugSchema } from "@wcws/shared";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { ENGINE_LABEL } from "@/features/databases/database-model";
import { clearHandoff, peekHandoff } from "@/features/new/flow-memory";
import { progressPath } from "@/features/new/new-paths";
import { useCan } from "@/features/org/use-me";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Breadcrumbs } from "@/ui/breadcrumbs";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { sectionMeta } from "@/ui/section-map";
import { Skeleton } from "@/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { toast } from "@/ui/toast";
import { dnsNoteText } from "./dns-check-model";
import { EditorProvider, IssuesProvider, SectionHeading, SpecField } from "./form-kit";
import {
	apiErrorToIssues,
	errorsOnly,
	type FieldIssue,
	groupIssues,
	visibleIssues,
} from "./issues";
import { nodeLabel } from "./nodes";
import { PolicyPanel, SpecPreview } from "./PolicyPanel";
import { markWritten, pendingSecretPaths, planSecretWrites } from "./secret-refs";
import { SECTIONS, type SectionId, sectionById, sectionForPath } from "./sections/registry";
import {
	buildSpec,
	defaultSpecForm,
	formSignature,
	type SpecForm,
	suggestServiceName,
} from "./spec-form";
import { UnsavedGuard } from "./UnsavedGuard";
import { useEnvironmentsOfProject } from "./use-environments";
import { useNodeOptions } from "./use-nodes";
import { usePreflight } from "./use-preflight";
import { useSecretWriter } from "./use-secret-writes";

type StepId = SectionId | "review";

const STEPS: readonly { id: StepId; label: string }[] = [
	...SECTIONS.map((s) => ({ id: s.id, label: sectionMeta(s.id).label })),
	{ id: "review", label: "Review" },
];

const EMPTY = defaultSpecForm();

/** The preflight path of a link whose database the guided flow creates together with the service. */
function isPendingLink(path: string, form: SpecForm, database: string): boolean {
	const match = /^databaseLinks\.(\d+)\.service$/.exec(path);
	return match !== null && form.databaseLinks[Number(match[1])]?.service === database;
}

function Stepper({
	current,
	onSelect,
	errorSteps,
	visited,
}: {
	current: StepId;
	onSelect: (id: StepId) => void;
	errorSteps: ReadonlySet<StepId>;
	visited: ReadonlySet<StepId>;
}) {
	return (
		<nav aria-label="Steps" className="min-w-0">
			<ol className="flex gap-1 overflow-x-auto pb-1 [scrollbar-width:none] lg:sticky lg:top-20 lg:flex-col lg:overflow-visible">
				{STEPS.map((s, i) => {
					const active = s.id === current;
					const bad = errorSteps.has(s.id);
					const done = visited.has(s.id) && !bad && !active;
					return (
						<li key={s.id} className="shrink-0">
							<button
								type="button"
								aria-current={active ? "step" : undefined}
								onClick={() => onSelect(s.id)}
								className={cn(
									"flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors focus-ring",
									active
										? "bg-white/[0.07] text-fg"
										: "text-muted hover:bg-white/[0.04] hover:text-fg",
								)}
							>
								<span
									className={cn(
										"num grid size-5 shrink-0 place-items-center rounded-full border text-[10.5px]",
										bad
											? "border-danger/50 text-danger"
											: active
												? "border-accent bg-accent text-accent-fg"
												: done
													? "border-accent-line text-accent"
													: "border-line-strong text-faint",
									)}
								>
									{bad ? (
										<WarningCircle weight="fill" className="size-3.5" aria-label="Has errors" />
									) : done ? (
										<Check weight="bold" className="size-3" aria-label="Done" />
									) : (
										i + 1
									)}
								</span>
								{s.label}
							</button>
						</li>
					);
				})}
			</ol>
		</nav>
	);
}

function Summary({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="grid gap-1 py-3 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-6">
			<dt className="text-[13px] text-muted">{label}</dt>
			<dd className="num min-w-0 break-all text-[13px] text-fg">{children}</dd>
		</div>
	);
}

export function CreateServicePage() {
	const { projectId = "" } = useParams();
	const [params] = useSearchParams();
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const nodes = useNodeOptions();

	const project = useQuery(trpc.project.get.queryOptions({ id: projectId }));
	const environments = useEnvironmentsOfProject(projectId);
	const environment =
		environments.items.find((e) => e.id === params.get("env")) ?? environments.items[0];

	// the guided flow hands over what it knows; nothing of it outlives this page
	const [handoff] = useState(() => peekHandoff(projectId, params.get("env") ?? ""));
	useEffect(() => clearHandoff, []);
	const [form, setForm] = useState(handoff?.form ?? EMPTY);
	const [name, setName] = useState<string | null>(handoff?.name ?? null);
	const [step, setStep] = useState<StepId>("source");
	const [visited, setVisited] = useState<ReadonlySet<StepId>>(new Set());
	const [revealAll, setRevealAll] = useState(false);
	const [apiIssues, setApiIssues] = useState<FieldIssue[]>([]);
	const [formWide, setFormWide] = useState<string | null>(null);
	const bypass = useRef(false);
	const databaseCreated = useRef(false);
	const wwwTouched = useRef(false);

	// preselect a node once, so the common one-server setup needs no click
	const preselected = useRef(false);
	useEffect(() => {
		if (preselected.current || nodes.loading || nodes.options.length === 0) return;
		preselected.current = true;
		const pick = nodes.options.find((n) => n.status === "online") ?? nodes.options[0];
		if (pick) setForm((f) => (f.nodeId === "" ? { ...f, nodeId: pick.id } : f));
	}, [nodes.loading, nodes.options]);

	const shownName = name ?? suggestServiceName(form);
	const built = useMemo(() => buildSpec(form, shownName), [form, shownName]);
	const pendingSecrets = useMemo(() => pendingSecretPaths(form), [form]);
	const [storing, setStoring] = useState(false);
	const nameIssues: FieldIssue[] = useMemo(() => {
		const parsed = slugSchema.safeParse(shownName);
		return parsed.success
			? []
			: [
					{
						path: "name",
						message:
							shownName === ""
								? "Give the service a name."
								: (parsed.error.issues[0]?.message ?? "Invalid name."),
						severity: "error",
						origin: "form",
					},
				];
	}, [shownName]);

	const preflight = usePreflight({
		environmentId: environment?.id ?? "",
		built,
		rows: form,
		enabled: environment !== undefined,
		pendingSecrets,
	});
	const writeSecrets = useSecretWriter(environment?.id ?? "");

	// a database the guided flow still has to create cannot exist yet, so a link to it is no policy problem
	const pendingDatabase = handoff?.database ?? null;
	const policyIssues = useMemo(
		() =>
			pendingDatabase
				? preflight.issues.filter((i) => !isPendingLink(i.path, form, pendingDatabase.name))
				: preflight.issues,
		[preflight.issues, pendingDatabase, form],
	);
	const allIssues = useMemo(
		() => [...(built.ok ? [] : built.issues), ...nameIssues, ...policyIssues, ...apiIssues],
		[built, nameIssues, policyIssues, apiIssues],
	);
	const visible = useMemo(
		() =>
			visibleIssues(allIssues, (path) => {
				if (revealAll) return true;
				const id = sectionForPath(path);
				return id !== null && visited.has(id);
			}),
		[allIssues, revealAll, visited],
	);
	const issueMap = useMemo(() => groupIssues(visible), [visible]);
	const errorSteps = useMemo(() => {
		const out = new Set<StepId>();
		for (const i of errorsOnly(visible)) {
			const id = sectionForPath(i.path);
			if (id) out.add(id);
		}
		return out;
	}, [visible]);

	const dirty = formSignature(form) !== formSignature(EMPTY) || name !== null;

	const createDatabase = useMutation(trpc.database.create.mutationOptions());
	const deploy = useMutation(trpc.service.deploy.mutationOptions());
	const create = useMutation(
		trpc.service.create.mutationOptions({
			onSuccess: (created) => {
				bypass.current = true;
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				void queryClient.invalidateQueries(trpc.project.pathFilter());
				for (const note of created.dnsNotes) {
					const text = dnsNoteText(note);
					if (text) toast[text.tone](text.text);
				}
				if (handoff) {
					// started from the guided flow: end where it ends, on the live progress page
					toast.success("Service created", { description: created.name });
					deploy
						.mutateAsync({ id: created.id })
						.then((queued) => navigate(progressPath(created.id, queued.deploymentId)))
						.catch(() => navigate(progressPath(created.id)));
					return;
				}
				toast.success("Service created", { description: created.name });
				void navigate(`/projects/${projectId}/services/${created.id}`);
			},
			onError: (e) => {
				const info = apiError(e);
				const issues = apiErrorToIssues(info, form).map((i) =>
					i.path === "" && info.code === "CONFLICT" ? { ...i, path: "name" } : i,
				);
				setApiIssues(issues.filter((i) => i.path !== ""));
				setFormWide(issues.find((i) => i.path === "")?.message ?? null);
				if (issues.every((i) => i.path !== "") && issues.length > 0) setRevealAll(true);
			},
		}),
	);

	function goTo(next: StepId) {
		setVisited((v) => new Set(v).add(step));
		setStep(next);
		window.scrollTo({ top: 0 });
	}
	function edit(next: typeof form) {
		setForm(next);
		if (apiIssues.length > 0) setApiIssues([]);
		setFormWide(null);
	}

	/** Secrets for new basic auth users and secret files go in first; the service only references them. */
	async function submit() {
		setRevealAll(true);
		const firstBad = [...errorsOnly(allIssues)]
			.map((i) => sectionForPath(i.path))
			.find((id): id is SectionId => id !== null);
		if (firstBad || !built.ok || !environment) {
			if (firstBad) setStep(firstBad);
			return;
		}
		setStoring(true);
		setFormWide(null);
		try {
			const outcome = await writeSecrets(planSecretWrites(form, shownName));
			if (outcome.written.length > 0) {
				setForm((f) => markWritten(f, shownName, outcome.written));
			}
			if (outcome.failed) {
				const { write, message } = outcome.failed;
				setApiIssues([{ path: write.path, message, severity: "error", origin: "api" }]);
				setFormWide(`Could not store ${write.label}: ${message}`);
				setStep(sectionForPath(write.path) ?? step);
				return;
			}
			if (pendingDatabase && !databaseCreated.current) {
				try {
					await createDatabase.mutateAsync({
						environmentId: environment.id,
						nodeId: form.nodeId,
						engine: pendingDatabase.engine,
						name: pendingDatabase.name,
						size: "small",
					});
					databaseCreated.current = true;
				} catch (e) {
					setFormWide(
						`Could not create the database ${pendingDatabase.name}: ${apiError(e).message}`,
					);
					return;
				}
			}
			create.mutate({ environmentId: environment.id, name: shownName, spec: built.spec });
		} finally {
			setStoring(false);
		}
	}

	if (!can.loaded || project.isPending || environments.isPending) {
		return (
			<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6" aria-busy="true">
				<Skeleton className="h-4 w-64" />
				<Skeleton className="h-9 w-56" />
				<Skeleton className="h-96 w-full" />
			</div>
		);
	}
	if (project.isError) {
		return (
			<div className="mx-auto w-full max-w-[1400px]">
				<ErrorState
					title="Could not open this project"
					error={project.error}
					onRetry={() => void project.refetch()}
					actions={
						<Button asChild variant="outline">
							<Link to="/projects">All projects</Link>
						</Button>
					}
				/>
			</div>
		);
	}
	if (!can("service:create")) {
		return (
			<div className="mx-auto w-full max-w-[1400px]">
				<EmptyState
					icon={WarningCircle}
					title="You cannot create services"
					description="Creating a service needs the service:create permission. Ask an organization admin to add it to your role."
					actions={
						<Button asChild variant="outline">
							<Link to={`/projects/${projectId}`}>Back to project</Link>
						</Button>
					}
				/>
			</div>
		);
	}
	if (!environment) {
		return (
			<div className="mx-auto w-full max-w-[1400px]">
				<EmptyState
					icon={WarningCircle}
					title="Create an environment first"
					description="A service lives inside an environment such as production or staging."
					actions={
						<Button asChild variant="primary">
							<Link to={`/projects/${projectId}`}>Open project</Link>
						</Button>
					}
				/>
			</div>
		);
	}

	const stepIndex = STEPS.findIndex((s) => s.id === step);
	const prev = STEPS[stepIndex - 1];
	const next = STEPS[stepIndex + 1];
	const blocking = errorsOnly(allIssues).length;
	const visibleBlocking = errorsOnly(visible).length;
	const section = step === "review" ? null : sectionById(step);

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<div className="flex flex-col gap-4">
				<Breadcrumbs
					items={[
						{ label: "Projects", to: "/projects" },
						{ label: project.data.name, to: `/projects/${projectId}` },
						{ label: environment.name, to: `/projects/${projectId}?env=${environment.id}` },
						{ label: "New service" },
					]}
				/>
				<PageHeader
					title="New service"
					description={
						<>
							Deploys into <span className="text-fg">{environment.name}</span> of{" "}
							<span className="text-fg">{project.data.name}</span>. Nothing is stored until the last
							step.
							{pendingDatabase ? (
								<>
									{" "}
									A {ENGINE_LABEL[pendingDatabase.engine]} database named{" "}
									<span className="text-fg">{pendingDatabase.name}</span> is created first, with its
									own password, and linked to this service.
								</>
							) : null}
						</>
					}
				/>
			</div>

			<IssuesProvider value={issueMap}>
				<EditorProvider
					value={{
						environmentId: environment.id,
						nodes,
						readOnly: false,
						canCreateSecret: can("secret:create"),
						serviceName: shownName,
						...(pendingDatabase ? { pendingDatabases: [pendingDatabase] } : {}),
						wwwTouched,
					}}
				>
					<div className="grid grid-cols-1 gap-8 lg:grid-cols-[11rem_minmax(0,1fr)] xl:grid-cols-[11rem_minmax(0,1fr)_24rem]">
						<Stepper current={step} onSelect={goTo} errorSteps={errorSteps} visited={visited} />

						<div className="flex min-w-0 flex-col gap-8">
							{section ? (
								<>
									{step === "source" ? (
										<div className="flex flex-col gap-5 border-b pb-8">
											<SectionHeading
												title="Name"
												description="Used in container names and internal addresses. Lowercase letters, digits and dashes."
											/>
											<div className="max-w-sm">
												<SpecField path="name" label="Service name" required>
													<Input
														mono
														value={shownName}
														autoComplete="off"
														spellCheck={false}
														placeholder="storefront-api"
														onChange={(e) => {
															setName(e.target.value);
															setApiIssues((list) => list.filter((i) => i.path !== "name"));
														}}
													/>
												</SpecField>
											</div>
										</div>
									) : null}
									<section.Component form={form} onChange={edit} />
								</>
							) : (
								<div className="flex flex-col gap-6">
									<SectionHeading
										title="Review"
										description="Check the essentials. The full spec is on the right, and policy has already been checked against it."
									/>
									<dl className="divide-y">
										<Summary label="Name">{shownName || "not set"}</Summary>
										<Summary label="Source">
											{form.sourceType === "image"
												? form.image || "not set"
												: form.sourceType === "upload"
													? form.uploadFilename || (form.uploadId ? "Uploaded archive" : "not set")
													: `${form.repoUrl}@${form.ref}`}
										</Summary>
										<Summary label="Node">
											{form.nodeId ? nodeLabel(nodes, form.nodeId) : "not set"}
										</Summary>
										<Summary label="Replicas">{form.replicas}</Summary>
										<Summary label="Ports">
											{form.ports.length === 0
												? "none"
												: form.ports.map((p) => `${p.container}/${p.protocol}`).join(", ")}
										</Summary>
										<Summary label="Domains">
											{form.domains.length === 0
												? "none"
												: form.domains.map((d) => d.host).join(", ")}
										</Summary>
										<Summary label="Resources">
											{form.cpuMillis} m CPU, {form.memoryMiB} MiB
										</Summary>
										<Summary label="Environment">
											{form.env.filter((r) => r.key.trim() !== "").length} variables,{" "}
											{form.secretEnv.length} secrets
										</Summary>
										<Summary label="Linked databases">
											{form.databaseLinks.length === 0
												? "none"
												: form.databaseLinks
														.map(
															(l) =>
																`${l.env.trim() || "unnamed"} from ${l.service || "no database"}`,
														)
														.join(", ")}
										</Summary>
									</dl>
									{blocking > 0 ? (
										<p role="alert" className="text-[13px] text-danger">
											{blocking} problem{blocking === 1 ? "" : "s"} must be fixed first. The steps
											marked in red show where.
										</p>
									) : null}
									{formWide ? (
										<p role="alert" className="text-[13px] text-danger">
											{formWide}
										</p>
									) : null}
								</div>
							)}

							<div className="flex items-center justify-between gap-3 border-t pt-5">
								<Button
									variant="ghost"
									disabled={!prev}
									onClick={() => prev && goTo(prev.id)}
									leadingIcon={<ArrowLeft className="size-4" />}
								>
									Back
								</Button>
								{next ? (
									<Button
										variant={step === "source" || step === "placement" ? "primary" : "outline"}
										onClick={() => goTo(next.id)}
										trailingIcon={<ArrowRight className="size-4" />}
									>
										Next: {next.label}
									</Button>
								) : (
									<Button
										variant="primary"
										loading={create.isPending || storing}
										loadingLabel="Creating"
										onClick={() => void submit()}
									>
										{handoff ? "Create and deploy" : "Create service"}
									</Button>
								)}
							</div>
						</div>

						<aside
							aria-label="Policy and spec preview"
							className="min-w-0 max-xl:col-span-full lg:max-xl:col-start-2"
						>
							<div className="xl:sticky xl:top-20">
								<Tabs defaultValue="policy">
									<TabsList>
										<TabsTrigger value="policy">
											Policy
											{visibleBlocking > 0 ? (
												<span className="num rounded-full bg-danger-soft px-1.5 text-[10.5px] text-danger">
													{visibleBlocking}
												</span>
											) : null}
										</TabsTrigger>
										<TabsTrigger value="spec">Spec</TabsTrigger>
									</TabsList>
									<TabsContent value="policy">
										<PolicyPanel
											status={preflight.status}
											issues={visible}
											onJump={(id) => setStep(id)}
										/>
									</TabsContent>
									<TabsContent value="spec">
										<SpecPreview built={built} />
									</TabsContent>
								</Tabs>
							</div>
						</aside>
					</div>
				</EditorProvider>
			</IssuesProvider>

			<UnsavedGuard
				when={dirty}
				bypass={bypass}
				description="This service has not been created yet. Leaving now loses what you entered."
			/>
		</div>
	);
}
