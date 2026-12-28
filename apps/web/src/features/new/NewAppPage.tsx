import { ArrowSquareOut, CaretRight, LockSimple, WarningCircle } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { generatedHost } from "@wcws/shared";
import {
	type FormEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { useCan } from "@/features/org/use-me";
import { RegistryPicker } from "@/features/services/pickers";
import { newServicePath } from "@/features/services/ServicesTable";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useNodeOptions } from "@/features/services/use-nodes";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { BranchField } from "./BranchField";
import { BuildSection } from "./BuildSection";
import { DatabasePicker } from "./DatabasePicker";
import { DomainPicker } from "./DomainPicker";
import { EnvEditor } from "./EnvEditor";
import { forgetDraft, recallDraft, rememberDraft, setHandoff } from "./flow-memory";
import {
	type AppSourceKind,
	appBranch,
	appDatabase,
	appHost,
	appName,
	appPort,
	buildGuidedForm,
	emptyDraft,
	type GuidedDraft,
	type GuidedProblems,
	hasProblems,
	mapIssues,
	missingPermissionMessage,
	portHint,
	requiredPermissions,
	validateDraft,
} from "./guided-model";
import { progressPath } from "./new-paths";
import { RepoStep } from "./RepoStep";
import { StepIndicator } from "./StepIndicator";
import { DeployFailure, STAGE_LABEL, useGuidedDeploy } from "./use-guided-deploy";
import { type Target, WhereLine } from "./WhereLine";

function Block({
	id,
	title,
	hint,
	children,
}: {
	id: string;
	title: string;
	hint?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section aria-labelledby={`${id}-heading`} className="flex flex-col gap-4 border-t pt-8">
			<div>
				<h2 id={`${id}-heading`} className="text-[15px] font-medium tracking-tight text-fg">
					{title}
				</h2>
				{hint ? <p className="mt-1 max-w-[60ch] text-[13px] text-muted">{hint}</p> : null}
			</div>
			{children}
		</section>
	);
}

const NO_PROBLEMS: GuidedProblems = { env: [] };

export function NewGitPage() {
	return <NewAppPage source="git" />;
}

export function NewImagePage() {
	return <NewAppPage source="image" />;
}

function NewAppPage({ source }: { source: AppSourceKind }) {
	const trpc = useTRPC();
	const can = useCan();
	const navigate = useNavigate();
	const [params] = useSearchParams();
	const nodes = useNodeOptions();
	const memoryKey = `app:${source}`;
	const [draft, setDraft] = useState<GuidedDraft>(
		() => recallDraft(memoryKey) ?? emptyDraft(source),
	);
	const [target, setTarget] = useState<Target | null>(null);
	const [nodeId, setNodeId] = useState("");
	const [showProblems, setShowProblems] = useState(false);
	const [server, setServer] = useState<{
		problems: Omit<GuidedProblems, "env">;
		general: string[];
	}>({
		problems: {},
		general: [],
	});
	const formRef = useRef<HTMLFormElement>(null);
	const nameRef = useRef<HTMLInputElement>(null);
	const deploy = useGuidedDeploy();

	useEffect(() => rememberDraft(memoryKey, draft), [memoryKey, draft]);

	/** Every edit clears what the server said about the previous answers. */
	const edit = useCallback((change: (d: GuidedDraft) => GuidedDraft) => {
		setDraft(change);
		setServer((s) =>
			s.general.length > 0 || Object.keys(s.problems).length > 0
				? { problems: {}, general: [] }
				: s,
		);
	}, []);

	// a database page's "Connect an app" arrives with that database and its project already chosen
	const databaseId = params.get("database");
	const linkedService = useQuery(
		trpc.service.get.queryOptions({ id: databaseId ?? "" }, { enabled: databaseId !== null }),
	);
	const linkedEnvironment = useQuery(
		trpc.environment.get.queryOptions(
			{ id: linkedService.data?.environmentId ?? "" },
			{ enabled: linkedService.data !== undefined },
		),
	);
	const preselected = useRef(false);
	useEffect(() => {
		const db = linkedService.data;
		const env = linkedEnvironment.data;
		if (preselected.current || !db || !env || !db.spec.database) return;
		preselected.current = true;
		const engine = db.spec.database.engine;
		edit((d) => ({ ...d, database: { kind: "existing", engine, name: db.name, linkEnv: null } }));
		setTarget({ kind: "existing", projectId: env.projectId, environmentId: env.id });
	}, [linkedService.data, linkedEnvironment.data, edit]);

	const repo = draft.repo;
	const branch = appBranch(draft);
	const inspect = useQuery(
		trpc.gitProvider.inspectRepository.queryOptions(
			{
				id: repo?.providerId ?? "",
				repository: repo?.fullName ?? "owner/name",
				ref: branch.trim() || "main",
			},
			{
				enabled:
					source === "git" && repo !== null && repo.providerId !== "" && can("gitProvider:read"),
				staleTime: 5 * 60_000,
				retry: false,
			},
		),
	);
	const detection = inspect.data;
	const inspecting = inspect.isFetching;

	const settings = useQuery(
		trpc.settings.get.queryOptions(undefined, { enabled: can("settings:read") }),
	);
	const chosenNode = nodes.options.find((n) => n.id === nodeId);
	const serverAddress = chosenNode?.publicAddress ?? null;
	const generated = useMemo(
		() =>
			generatedHost({
				name: appName(draft),
				baseDomain: settings.data?.baseDomain ?? null,
				serverAddress,
			}),
		[draft, settings.data?.baseDomain, serverAddress],
	);

	const environments = useEnvironmentsOfProject(
		target?.kind === "existing" ? target.projectId : "",
	);
	const plan = {
		newProject: target?.kind === "new",
		newEnvironment:
			target?.kind === "existing" && target.environmentId === "" && !environments.isPending,
	};
	const permissionMessage = can.loaded
		? missingPermissionMessage(requiredPermissions(draft, plan), can)
		: null;

	const clientProblems = validateDraft(draft, { detection });
	const problems: GuidedProblems = showProblems
		? { ...clientProblems, ...server.problems }
		: {
				...NO_PROBLEMS,
				...(draft.name !== null && clientProblems.name ? { name: clientProblems.name } : {}),
				...server.problems,
			};
	const hasOnline = nodes.options.some((n) => n.status === "online");
	const ready = target !== null && nodeId !== "" && !permissionMessage;

	function focusFirstProblem() {
		window.setTimeout(() => {
			formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
		}, 0);
	}

	async function onSubmit(e: FormEvent) {
		e.preventDefault();
		setShowProblems(true);
		if (hasProblems(clientProblems)) {
			focusFirstProblem();
			return;
		}
		if (!target || nodeId === "") return;
		try {
			const result = await deploy.run({ draft, detection, generated, nodeId, target });
			forgetDraft(memoryKey);
			void navigate(progressPath(result.serviceId, result.deploymentId));
		} catch (error) {
			if (error instanceof DeployFailure) {
				if (error.stage === "deploy" && error.serviceId) {
					forgetDraft(memoryKey);
					void navigate(progressPath(error.serviceId));
					return;
				}
				const mapped = mapIssues(error.issues);
				const fields = Object.keys(mapped.problems).length > 0;
				setServer({
					problems: mapped.problems,
					general: mapped.general.length > 0 ? mapped.general : fields ? [] : [error.message],
				});
				focusFirstProblem();
				return;
			}
			setServer({ problems: {}, general: [apiError(error).message] });
		}
	}

	async function openAdvanced() {
		if (!target) return;
		try {
			const ids = await deploy.prepare(target);
			const database = appDatabase(draft);
			setHandoff({
				projectId: ids.projectId,
				environmentId: ids.environmentId,
				form: buildGuidedForm(draft, { nodeId, detection, generated }),
				name: appName(draft),
				database:
					database && !database.existing ? { engine: database.engine, name: database.name } : null,
			});
			void navigate(newServicePath(ids.projectId, ids.environmentId));
		} catch (error) {
			setServer({
				problems: {},
				general: [error instanceof Error ? error.message : "Could not open the advanced settings."],
			});
		}
	}

	const step = source === "git" && repo === null ? "repository" : "configure";
	const steps =
		source === "git"
			? [
					{ id: "repository", label: "Pick a repository" },
					{ id: "configure", label: "Configure" },
					{ id: "deploy", label: "Deploy" },
				]
			: [
					{ id: "configure", label: "Configure" },
					{ id: "deploy", label: "Deploy" },
				];

	// a new step starts at the top, with the keyboard on its first field
	useEffect(() => {
		window.scrollTo({ top: 0 });
		if (step === "configure") nameRef.current?.focus();
	}, [step]);

	const busy = deploy.stage !== null;
	const host = appHost(draft, generated);
	const name = appName(draft);
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
			<PageHeader
				title={source === "git" ? "Deploy from a Git repository" : "Deploy a Docker image"}
				description={
					source === "git"
						? "Pick a repository, check the settings and deploy. Everything else has a sensible default."
						: "Name the image, check the settings and deploy. Everything else has a sensible default."
				}
				actions={
					<Button asChild variant="ghost">
						<Link to="/new">Other ways to start</Link>
					</Button>
				}
			/>
			<StepIndicator steps={steps} current={step} />

			{step === "repository" ? (
				<RepoStep
					onPick={(picked) =>
						edit((d) => ({ ...d, repo: picked, branch: null, build: null, port: null }))
					}
				/>
			) : (
				<form
					ref={formRef}
					onSubmit={(e) => void onSubmit(e)}
					noValidate
					aria-label={source === "git" ? "Deploy from a Git repository" : "Deploy a Docker image"}
					className="flex flex-col gap-8"
				>
					<WhereLine
						target={target}
						onTarget={setTarget}
						nodes={nodes}
						nodeId={nodeId}
						onNodeId={setNodeId}
						preselect={{ projectId: params.get("project"), environmentId: params.get("env") }}
						disabled={busy}
					/>
					{!nodes.loading && !hasOnline ? (
						<p role="alert" className="flex items-start gap-2 text-[13px] text-warn">
							<WarningCircle aria-hidden className="mt-0.5 size-4 shrink-0" weight="fill" />
							<span>
								No server is connected, so there is nowhere to run your app.{" "}
								<Link to="/nodes?add=1" className="underline underline-offset-4">
									Connect a server
								</Link>
							</span>
						</p>
					) : null}

					{source === "git" && repo ? (
						<div className="flex items-center justify-between gap-3 rounded-lg border border-line-strong bg-surface-1 px-4 py-3">
							<div className="min-w-0">
								<p className="eyebrow">Repository</p>
								<p className="num truncate text-[13px] text-fg">{repo.fullName}</p>
							</div>
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() =>
									edit((d) => ({ ...d, repo: null, branch: null, build: null, port: null }))
								}
							>
								Change
							</Button>
						</div>
					) : null}

					<Block id="name" title="Name" hint="Used in addresses and container names.">
						<Field label="App name" required error={problems.name ?? null}>
							<Input
								ref={nameRef}
								mono
								value={name}
								disabled={busy}
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								placeholder="my-app"
								onChange={(e) => edit((d) => ({ ...d, name: e.target.value }))}
							/>
						</Field>
					</Block>

					{source === "image" ? (
						<Block id="image" title="Image">
							<Field
								label="Image name"
								required
								error={problems.image ?? null}
								helper="For example nginx:1.27 or ghcr.io/acme/shop:2. Private image? Add the registry under Settings, then pick it below."
							>
								<Input
									mono
									value={draft.image}
									disabled={busy}
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									placeholder="nginx:1.27"
									onChange={(e) => edit((d) => ({ ...d, image: e.target.value }))}
								/>
							</Field>
							{can("registry:read") ? (
								<Field label="Registry login" helper="Only for private images.">
									<RegistryPicker
										value={draft.registryId}
										disabled={busy}
										onChange={(registryId) => edit((d) => ({ ...d, registryId }))}
									/>
								</Field>
							) : null}
						</Block>
					) : null}

					{source === "git" && repo ? (
						<>
							<Block id="branch" title="Branch">
								<BranchField
									repo={repo}
									value={branch}
									error={problems.branch}
									disabled={busy}
									onChange={(next) =>
										edit((d) => ({ ...d, branch: next, build: null, port: null }))
									}
								/>
							</Block>
							<Block id="build" title="Build">
								<BuildSection
									draft={draft}
									detection={detection}
									inspecting={inspecting}
									disabled={busy}
									onBuild={(build) => edit((d) => ({ ...d, build }))}
								/>
							</Block>
						</>
					) : null}

					<Block id="port" title="Port">
						<Field
							label="Port"
							required
							error={problems.port ?? null}
							helper={portHint(draft, detection)}
							className="max-w-[12rem]"
						>
							<Input
								mono
								inputMode="numeric"
								value={appPort(draft, detection)}
								disabled={busy}
								autoComplete="off"
								onChange={(e) => edit((d) => ({ ...d, port: e.target.value }))}
							/>
						</Field>
					</Block>

					<Block
						id="env"
						title="Environment variables"
						hint="Settings your app reads, like API keys. Names that look secret are kept encrypted."
					>
						<EnvEditor
							rows={draft.env}
							issues={problems.env}
							disabled={busy}
							onChange={(env) => edit((d) => ({ ...d, env }))}
						/>
					</Block>

					<Block
						id="database"
						title="Add a database"
						hint="Optional. We create it in the same project and connect it to your app."
					>
						<DatabasePicker
							choice={draft.database}
							appName={name}
							problems={problems}
							disabled={busy}
							onChange={(database) => edit((d) => ({ ...d, database }))}
						/>
					</Block>

					<Block
						id="domain"
						title="Domain"
						hint="Where people open your app. HTTPS is set up for you."
					>
						<DomainPicker
							choice={draft.domain}
							generated={generated}
							serverAddress={serverAddress}
							error={problems.domain}
							disabled={busy}
							onChange={(domain) => edit((d) => ({ ...d, domain }))}
						/>
					</Block>

					<button
						type="button"
						onClick={() => void openAdvanced()}
						disabled={busy || !target}
						className="group flex w-full items-center justify-between gap-4 rounded-lg border border-line-strong px-4 py-3 text-left transition-colors hover:bg-white/[0.04] focus-ring disabled:opacity-50"
					>
						<span className="min-w-0">
							<span className="block text-[13px] font-medium text-fg">Advanced settings</span>
							<span className="block text-xs text-muted">
								Resources, health checks, storage, scaling and more. Everything you entered comes
								along.
							</span>
						</span>
						<CaretRight
							aria-hidden
							className="size-4 shrink-0 text-faint transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none"
						/>
					</button>

					<div className="sticky bottom-0 z-10 -mx-4 flex flex-col gap-3 border-t bg-bg/90 px-4 py-4 backdrop-blur sm:-mx-6 sm:px-6">
						{permissionMessage ? (
							<p role="alert" className="flex items-start gap-2 text-[13px] text-warn">
								<WarningCircle aria-hidden className="mt-0.5 size-4 shrink-0" weight="fill" />
								{permissionMessage}
							</p>
						) : null}
						{server.general.map((message) => (
							<p
								key={message}
								role="alert"
								className="flex items-start gap-2 text-[13px] text-danger"
							>
								<WarningCircle aria-hidden className="mt-0.5 size-4 shrink-0" weight="fill" />
								{message}
							</p>
						))}
						<div className="flex flex-wrap items-center gap-4">
							<Button
								type="submit"
								variant="primary"
								size="lg"
								loading={busy}
								loadingLabel={deploy.stage ? STAGE_LABEL[deploy.stage] : "Deploying"}
								disabled={!ready}
							>
								Deploy
							</Button>
							<p className="flex min-w-0 items-center gap-2 text-xs text-muted">
								{host ? (
									<>
										<LockSimple aria-hidden className="size-3.5 shrink-0 text-faint" />
										<span className="num truncate">{host}</span>
									</>
								) : (
									<>
										<ArrowSquareOut aria-hidden className="size-3.5 shrink-0 text-faint" />
										No domain yet. You can add one later.
									</>
								)}
							</p>
						</div>
					</div>
				</form>
			)}
		</div>
	);
}
