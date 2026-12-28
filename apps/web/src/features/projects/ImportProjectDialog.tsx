import { CheckCircle, FileArrowUp } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { MAX_BUNDLE_BYTES, type ProjectBundle } from "@wcws/shared";
import { type ChangeEvent, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { useDrainPages } from "@/features/services/hooks";
import { NODE_STATUS_TONE, type NodeOptionsState } from "@/features/services/nodes";
import { GitProviderPicker, RegistryPicker } from "@/features/services/pickers";
import { useNodeOptions } from "@/features/services/use-nodes";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input, Textarea } from "@/ui/input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";
import { toast } from "@/ui/toast";
import {
	buildImportRequest,
	bundleCounts,
	defaultOptions,
	type ImportMapping,
	type ImportOptions,
	type LeftOutVariable,
	leftOutVariables,
	type NodeNeed,
	newImportKey,
	nodeNeeds,
	type OptionErrors,
	type ProviderNeed,
	providerNeeds,
	type RegistryNeed,
	readBundle,
	registryNeeds,
	reviewNotes,
	secretsByEnvironment,
	secretsLink,
	suggestIntegrationMap,
	suggestNodeMap,
	unmappedNodes,
	validateOptions,
} from "./bundle-model";

type ImportResult = inferRouterOutputs<AppRouter>["project"]["import"];
type Step = "source" | "map" | "review" | "done";

const STEPS: ReadonlyArray<{ id: Exclude<Step, "done">; label: string }> = [
	{ id: "source", label: "Bundle" },
	{ id: "map", label: "Map" },
	{ id: "review", label: "Review" },
];

export interface ImportProjectDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

export function ImportProjectDialog(props: ImportProjectDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function StepIndicator({ step }: { step: Step }) {
	const current = STEPS.findIndex((s) => s.id === step);
	return (
		<ol className="flex items-center gap-3 text-xs" aria-label="Import steps">
			{STEPS.map((s, i) => (
				<li
					key={s.id}
					aria-current={i === current ? "step" : undefined}
					className={
						i === current ? "font-medium text-fg" : i < current ? "text-muted" : "text-faint"
					}
				>
					<span className="num mr-1.5">{i + 1}.</span>
					{s.label}
				</li>
			))}
		</ol>
	);
}

/** The wizard's state lives here; each step is a pure view of it. The dialog mounts it fresh every time it opens. */
function Body({ onOpenChange }: ImportProjectDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	// One key per wizard session: a retry after a lost response replays the first result instead of importing twice.
	const [idempotencyKey] = useState(() => newImportKey());
	const [step, setStep] = useState<Step>("source");
	const [text, setText] = useState("");
	const [sourceError, setSourceError] = useState<{ message: string; issues: string[] } | null>(
		null,
	);
	const [bundle, setBundle] = useState<ProjectBundle | null>(null);
	const [options, setOptions] = useState<ImportOptions>({ projectName: "", projectSlug: "" });
	const [optionErrors, setOptionErrors] = useState<OptionErrors>({});
	const [choices, setChoices] = useState<Partial<ImportMapping>>({});
	const [mapError, setMapError] = useState<string | null>(null);
	const [result, setResult] = useState<ImportResult | null>(null);

	const nodes = useNodeOptions();
	const providerAccess = can("gitProvider:read");
	const registryAccess = can("registry:read");
	const providerList = useInfiniteQuery(
		trpc.gitProvider.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: providerAccess },
		),
	);
	const registryList = useInfiniteQuery(
		trpc.registry.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: registryAccess },
		),
	);
	useDrainPages(providerList);
	useDrainPages(registryList);

	const needs = useMemo(
		() =>
			bundle
				? {
						nodes: nodeNeeds(bundle),
						providers: providerNeeds(bundle),
						registries: registryNeeds(bundle),
					}
				: { nodes: [], providers: [], registries: [] },
		[bundle],
	);
	// What the user picked wins over the suggestion; an explicit "none" (empty id) is a pick too.
	const mapping: ImportMapping = useMemo(() => {
		const integrations = suggestIntegrationMap(needs.providers, needs.registries, {
			providers: providerList.data?.pages.flatMap((p) => p.items) ?? [],
			registries: registryList.data?.pages.flatMap((r) => r.items) ?? [],
		});
		return {
			nodes: { ...suggestNodeMap(needs.nodes, nodes.options), ...choices.nodes },
			gitProviders: { ...integrations.gitProviders, ...choices.gitProviders },
			registries: { ...integrations.registries, ...choices.registries },
		};
	}, [needs, nodes.options, providerList.data, registryList.data, choices]);

	const run = useMutation(
		trpc.project.import.mutationOptions({
			onSuccess: (data) => {
				void queryClient.invalidateQueries(trpc.project.pathFilter());
				void queryClient.invalidateQueries(trpc.environment.pathFilter());
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				toast.success("Project imported", { description: data.project.name });
				setResult(data);
				setStep("done");
			},
		}),
	);

	const pick = (kind: keyof ImportMapping, key: string, id: string) =>
		setChoices((c) => ({ ...c, [kind]: { ...c[kind], [key]: id } }));

	async function onFile(e: ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		if (file.size > MAX_BUNDLE_BYTES) {
			setSourceError({ message: "This file is too large to be a project bundle.", issues: [] });
			return;
		}
		setText(await file.text());
		setSourceError(null);
	}

	function parse() {
		const read = readBundle(text);
		if (!read.ok) {
			setSourceError({
				message: read.message,
				issues: read.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)),
			});
			return;
		}
		setSourceError(null);
		setBundle(read.bundle);
		setOptions(defaultOptions(read.bundle));
		setChoices({});
		setStep("map");
	}

	function toReview() {
		if (!bundle) return;
		const errors = validateOptions(options);
		setOptionErrors(errors);
		const missing = unmappedNodes(needs.nodes, mapping);
		setMapError(
			missing.length > 0
				? `Choose where ${missing.map((ref) => needs.nodes.find((n) => n.ref === ref)?.name ?? ref).join(", ")} should run.`
				: null,
		);
		if (Object.keys(errors).length === 0 && missing.length === 0) setStep("review");
	}

	if (step === "done" && result) {
		return (
			<DialogContent
				size="lg"
				title={`Imported ${result.project.name}`}
				description="Nothing was deployed and no secret was created."
			>
				<Done result={result} onClose={() => onOpenChange(false)} />
			</DialogContent>
		);
	}

	return (
		<DialogContent
			size="lg"
			title="Import a project"
			description="Recreate a project from an exported bundle: its environments, services and compose stacks."
		>
			<div className="flex flex-col gap-5">
				<StepIndicator step={step} />
				{step === "source" ? (
					<SourceStep text={text} onText={setText} onFile={onFile} error={sourceError} />
				) : null}
				{step === "map" && bundle ? (
					<MapStep
						options={options}
						errors={optionErrors}
						onOptions={(patch) => setOptions((o) => ({ ...o, ...patch }))}
						needs={needs}
						mapping={mapping}
						nodes={nodes}
						onPick={pick}
						error={mapError}
					/>
				) : null}
				{step === "review" && bundle ? (
					<ReviewStep
						bundle={bundle}
						options={options}
						notes={reviewNotes(bundle, mapping, nodes.options)}
						error={run.isError ? apiError(run.error).message : null}
					/>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					{step !== "source" ? (
						<Button
							variant="outline"
							disabled={run.isPending}
							onClick={() => {
								run.reset();
								setStep(step === "review" ? "map" : "source");
							}}
						>
							Back
						</Button>
					) : null}
					{step === "source" ? (
						<Button variant="primary" onClick={parse}>
							Continue
						</Button>
					) : null}
					{step === "map" ? (
						<Button variant="primary" onClick={toReview}>
							Review
						</Button>
					) : null}
					{step === "review" && bundle ? (
						<Button
							variant="primary"
							loading={run.isPending}
							onClick={() =>
								run.mutate(buildImportRequest(bundle, mapping, options, idempotencyKey))
							}
						>
							Import project
						</Button>
					) : null}
				</DialogFooter>
			</div>
		</DialogContent>
	);
}

function SourceStep(props: {
	text: string;
	onText: (text: string) => void;
	onFile: (e: ChangeEvent<HTMLInputElement>) => void;
	error: { message: string; issues: string[] } | null;
}) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className="flex flex-col gap-3">
			<div className="flex items-center gap-3">
				<input
					ref={input}
					type="file"
					accept=".json,application/json"
					className="sr-only"
					aria-label="Bundle file"
					tabIndex={-1}
					onChange={props.onFile}
				/>
				<Button
					variant="outline"
					leadingIcon={<FileArrowUp className="size-4" />}
					onClick={() => input.current?.click()}
				>
					Choose a file
				</Button>
				<span className="text-xs text-muted">a .wcws.json file, or paste its content below</span>
			</div>
			<Field label="Bundle JSON" hideLabel>
				<Textarea
					mono
					rows={9}
					spellCheck={false}
					placeholder='{ "format": "wcws.project", "version": 1, ... }'
					value={props.text}
					onChange={(e) => props.onText(e.target.value)}
				/>
			</Field>
			{props.error ? (
				<FormAlert>
					<p>{props.error.message}</p>
					{props.error.issues.length > 0 ? (
						<ul className="mt-1 list-disc pl-4 text-xs">
							{props.error.issues.map((i) => (
								<li key={i} className="num">
									{i}
								</li>
							))}
						</ul>
					) : null}
				</FormAlert>
			) : null}
		</div>
	);
}

interface Needs {
	nodes: NodeNeed[];
	providers: ProviderNeed[];
	registries: RegistryNeed[];
}

function MapStep(props: {
	options: ImportOptions;
	errors: OptionErrors;
	onOptions: (patch: Partial<ImportOptions>) => void;
	needs: Needs;
	mapping: ImportMapping;
	nodes: NodeOptionsState;
	onPick: (kind: keyof ImportMapping, key: string, id: string) => void;
	error: string | null;
}) {
	const { needs, mapping, nodes } = props;
	return (
		<div className="flex flex-col gap-5">
			<div className="grid gap-4 sm:grid-cols-2">
				<Field label="Project name" required error={props.errors.projectName ?? null}>
					<Input
						value={props.options.projectName}
						autoComplete="off"
						onChange={(e) => props.onOptions({ projectName: e.target.value })}
					/>
				</Field>
				<Field
					label="Slug"
					required
					error={props.errors.projectSlug ?? null}
					helper="Part of every container and namespace name. It cannot be changed later."
				>
					<Input
						mono
						value={props.options.projectSlug}
						autoComplete="off"
						spellCheck={false}
						onChange={(e) => props.onOptions({ projectSlug: e.target.value })}
					/>
				</Field>
			</div>

			{needs.nodes.length > 0 ? (
				<fieldset className="flex flex-col gap-3 border-t pt-4">
					<legend className="eyebrow">Servers and clusters</legend>
					<p className="text-xs text-muted">
						Node ids are never exported. Choose where each group of services runs here.
					</p>
					{needs.nodes.map((need) => (
						<Field
							key={need.ref}
							label={
								<span className="inline-flex items-center gap-2">
									{need.name}
									<Badge size="sm">{need.runtime}</Badge>
									<span className="text-xs font-normal text-muted">
										{need.services + need.stacks}{" "}
										{need.services + need.stacks === 1 ? "item" : "items"}
									</span>
								</span>
							}
							required
						>
							{nodes.loading ? (
								<Skeleton className="h-8 w-full" />
							) : nodes.available ? (
								<Select
									placeholder="Select where it runs"
									disabled={nodes.options.length === 0}
									value={mapping.nodes[need.ref] ?? ""}
									options={nodes.options.map((n) => ({
										value: n.id,
										disabled: n.status === "revoked",
										label: n.name,
										hint: (
											<span className="inline-flex items-center gap-1.5">
												<StatusDot tone={NODE_STATUS_TONE[n.status]} size="sm" />
												{n.runtime} · {n.status}
											</span>
										),
									}))}
									onValueChange={(id) => props.onPick("nodes", need.ref, id)}
								/>
							) : (
								<Input
									mono
									placeholder="nod_..."
									autoComplete="off"
									value={mapping.nodes[need.ref] ?? ""}
									onChange={(e) => props.onPick("nodes", need.ref, e.target.value.trim())}
								/>
							)}
						</Field>
					))}
				</fieldset>
			) : null}

			{needs.providers.length > 0 ? (
				<fieldset className="flex flex-col gap-3 border-t pt-4">
					<legend className="eyebrow">Git providers</legend>
					<p className="text-xs text-muted">
						Optional. Without one, a private repository cannot be cloned until you attach a
						provider.
					</p>
					{needs.providers.map((p) => (
						<Field
							key={p.ref}
							label={
								<span className="inline-flex items-center gap-2">
									{p.name}
									<Badge size="sm">{p.kind}</Badge>
								</span>
							}
						>
							<GitProviderPicker
								value={mapping.gitProviders[p.ref] ?? ""}
								onChange={(id) => props.onPick("gitProviders", p.ref, id)}
							/>
						</Field>
					))}
				</fieldset>
			) : null}

			{needs.registries.length > 0 ? (
				<fieldset className="flex flex-col gap-3 border-t pt-4">
					<legend className="eyebrow">Registries</legend>
					<p className="text-xs text-muted">
						Optional. Without one, images are pulled without credentials.
					</p>
					{needs.registries.map((r) => (
						<Field key={r.host} label={<span className="num">{r.host}</span>}>
							<RegistryPicker
								value={mapping.registries[r.host] ?? ""}
								onChange={(id) => props.onPick("registries", r.host, id)}
							/>
						</Field>
					))}
				</fieldset>
			) : null}

			{props.error ? <FormAlert>{props.error}</FormAlert> : null}
		</div>
	);
}

function Count({ label, value }: { label: string; value: number }) {
	return (
		<div>
			<dt className="eyebrow">{label}</dt>
			<dd className="num mt-1 text-lg text-fg">{value}</dd>
		</div>
	);
}

/** Plain variables the export left out because they look like credentials: names only, to be added again as secrets. */
function LeftOut({ items }: { items: LeftOutVariable[] }) {
	if (items.length === 0) return null;
	return (
		<div className="flex flex-col gap-2 border-t pt-4">
			<p className="eyebrow">Variables left out</p>
			<p className="text-xs text-muted">
				These looked like credentials, so the export did not include their values. Add them again,
				as secrets.
			</p>
			<ul className="text-[13px] text-muted">
				{items.map((i) => (
					<li key={`${i.environmentSlug}/${i.service}/${i.field}/${i.key}`}>
						{i.service} ({i.environmentSlug}):{" "}
						<span className="num">{i.field === "env" ? i.key : `build arg ${i.key}`}</span>
					</li>
				))}
			</ul>
		</div>
	);
}

function SecretNames({ groups }: { groups: Array<{ slug: string; secrets: string[] }> }) {
	const filled = groups.filter((g) => g.secrets.length > 0);
	if (filled.length === 0) return null;
	return (
		<ul className="flex flex-col gap-2">
			{filled.map((g) => (
				<li key={g.slug} className="text-[13px]">
					<span className="text-muted">{g.slug}</span>{" "}
					{g.secrets.map((s) => (
						<Badge key={s} mono size="sm" className="mr-1">
							{s}
						</Badge>
					))}
				</li>
			))}
		</ul>
	);
}

function ReviewStep(props: {
	bundle: ProjectBundle;
	options: ImportOptions;
	notes: string[];
	error: string | null;
}) {
	const counts = bundleCounts(props.bundle);
	return (
		<div className="flex flex-col gap-5">
			<p className="text-[13px] text-muted">
				Creates <span className="text-fg">{props.options.projectName.trim()}</span>{" "}
				<span className="num">({props.options.projectSlug})</span>. Services are created stopped:
				nothing is deployed until you deploy it.
			</p>
			<dl className="grid grid-cols-2 gap-4 sm:grid-cols-5">
				<Count label="Environments" value={counts.environments} />
				<Count label="Services" value={counts.services} />
				<Count label="Stacks" value={counts.stacks} />
				<Count label="Tags" value={counts.tags} />
				<Count label="Secrets to create" value={counts.secrets} />
			</dl>
			{counts.secrets > 0 ? (
				<div className="flex flex-col gap-2 border-t pt-4">
					<p className="eyebrow">Secrets you create afterwards</p>
					<p className="text-xs text-muted">
						Bundles carry names only, never values. Create these in each environment before you
						deploy.
					</p>
					<SecretNames groups={secretsByEnvironment(props.bundle)} />
				</div>
			) : null}
			<LeftOut items={leftOutVariables(props.bundle)} />
			{props.notes.length > 0 ? (
				<div className="flex flex-col gap-2 border-t pt-4">
					<p className="eyebrow">Worth knowing</p>
					<ul className="list-disc pl-4 text-[13px] text-muted">
						{props.notes.map((n) => (
							<li key={n}>{n}</li>
						))}
					</ul>
				</div>
			) : null}
			{props.error ? <FormAlert>{props.error}</FormAlert> : null}
		</div>
	);
}

function Done({ result, onClose }: { result: ImportResult; onClose: () => void }) {
	const byEnv = result.environments.map((env) => ({
		env,
		secrets: result.secretsToCreate.filter((s) => s.environmentId === env.id).map((s) => s.name),
	}));
	return (
		<div className="flex flex-col gap-5">
			<FormAlert tone="success">
				<span className="inline-flex items-center gap-1.5">
					<CheckCircle aria-hidden className="size-4" />
					{result.services.length} {result.services.length === 1 ? "service" : "services"},{" "}
					{result.environments.length}{" "}
					{result.environments.length === 1 ? "environment" : "environments"}
					{result.stacks.length > 0 ? `, ${result.stacks.length} stack(s)` : ""} created.
					{result.replayed ? " (This import had already run; nothing new was created.)" : ""}
				</span>
			</FormAlert>

			{result.secretsToCreate.length > 0 ? (
				<div className="flex flex-col gap-3">
					<p className="eyebrow">Create these secrets</p>
					<ul className="flex flex-col gap-3">
						{byEnv
							.filter((g) => g.secrets.length > 0)
							.map((g) => (
								<li key={g.env.id} className="flex flex-col gap-1.5 text-[13px]">
									<div className="flex items-center justify-between gap-3">
										<span className="font-medium text-fg">{g.env.name}</span>
										<Link
											className="text-xs text-accent hover:underline focus-ring"
											to={secretsLink(result.project.id, g.env.id)}
											onClick={onClose}
										>
											Open secrets
										</Link>
									</div>
									<div>
										{g.secrets.map((s) => (
											<Badge key={s} mono size="sm" className="mr-1">
												{s}
											</Badge>
										))}
									</div>
								</li>
							))}
					</ul>
				</div>
			) : null}

			<LeftOut items={result.redactedValues} />

			{result.stackSecretKeys.length > 0 ? (
				<div className="flex flex-col gap-2 border-t pt-4">
					<p className="eyebrow">Stack variables to set</p>
					<ul className="text-[13px] text-muted">
						{result.stackSecretKeys.map((s) => (
							<li key={`${s.environmentSlug}/${s.stack}`}>
								{s.stack} ({s.environmentSlug}): <span className="num">{s.keys.join(", ")}</span>
							</li>
						))}
					</ul>
				</div>
			) : null}

			{result.warnings.length > 0 ? (
				<div className="flex flex-col gap-2 border-t pt-4">
					<p className="eyebrow">Warnings</p>
					<ul className="list-disc pl-4 text-[13px] text-muted">
						{result.warnings.map((w) => (
							<li key={w}>{w}</li>
						))}
					</ul>
				</div>
			) : null}

			<DialogFooter>
				<Button variant="ghost" onClick={onClose}>
					Close
				</Button>
				<Button asChild variant="primary">
					<Link to={`/projects/${result.project.id}`} onClick={onClose}>
						Open project
					</Link>
				</Button>
			</DialogFooter>
		</div>
	);
}
