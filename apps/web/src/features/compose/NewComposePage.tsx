import { ArrowLeft, ArrowRight, Stack } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { FormAlert } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { apiFieldErrors } from "@/features/services/issues";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useNodeOptions } from "@/features/services/use-nodes";
import { DeployProgress } from "@/features/templates/DeployProgress";
import { apiError, useTRPC } from "@/lib/trpc";
import { Breadcrumbs } from "@/ui/breadcrumbs";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { toast } from "@/ui/toast";
import { ComposePreviewView } from "./ComposePreviewView";
import { ComposeSourceForm } from "./ComposeSourceForm";
import {
	buildPreviewRequest,
	type ComposeDraft,
	type ComposePreview,
	type DraftErrors,
	draftSignature,
	EMPTY_DRAFT,
	stackPath,
	summarizePreview,
	validateDraft,
} from "./compose-model";

type CreateResult = inferRouterOutputs<AppRouter>["compose"]["create"];
type Step = "source" | "review" | "done";

/**
 * New > Compose. Step one takes the source (pasted YAML or a git repository) and the stack environment; step two
 * shows what the server would create, including every blocked or ignored construct, before anything is stored.
 */
export function NewComposePage() {
	const { projectId = "" } = useParams();
	const [params] = useSearchParams();
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const nodes = useNodeOptions();
	const environments = useEnvironmentsOfProject(projectId);
	const project = useQuery(trpc.project.get.queryOptions({ id: projectId }));

	const [draft, setDraft] = useState<ComposeDraft>(EMPTY_DRAFT);
	const [errors, setErrors] = useState<DraftErrors>({});
	const [step, setStep] = useState<Step>("source");
	const [preview, setPreview] = useState<{ data: ComposePreview; signature: string } | null>(null);
	const [result, setResult] = useState<CreateResult | null>(null);
	const patch = useCallback((p: Partial<ComposeDraft>) => setDraft((d) => ({ ...d, ...p })), []);

	// Preselect what has only one answer: the environment from the link, else the first; the one online node.
	const preselected = useRef({ env: false, node: false });
	useEffect(() => {
		if (preselected.current.env || environments.items.length === 0) return;
		preselected.current.env = true;
		const wanted =
			environments.items.find((e) => e.id === params.get("env")) ?? environments.items[0];
		if (wanted) patch({ environmentId: wanted.id });
	}, [environments.items, params, patch]);
	useEffect(() => {
		if (preselected.current.node || nodes.loading || nodes.options.length === 0) return;
		preselected.current.node = true;
		const online = nodes.options.filter((n) => n.status === "online");
		const pick = online.length === 1 ? online[0] : undefined;
		if (pick) patch({ nodeId: pick.id });
	}, [nodes.loading, nodes.options, patch]);

	const previewMutation = useMutation(
		trpc.compose.preview.mutationOptions({
			onSuccess: (data) => {
				setPreview({ data, signature: draftSignature(draft) });
				setStep("review");
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e))),
		}),
	);
	const createMutation = useMutation(
		trpc.compose.create.mutationOptions({
			onSuccess: (data, variables) => {
				void queryClient.invalidateQueries(trpc.compose.pathFilter());
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				void queryClient.invalidateQueries(trpc.deployment.pathFilter());
				toast.success(variables.deploy ? `${draft.name.trim()} is deploying` : "Stack created");
				if (variables.deploy) {
					setResult(data);
					setStep("done");
				} else void navigate(stackPath(projectId, data.id));
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e))),
		}),
	);

	if (!can("service:create")) {
		return (
			<div className="mx-auto w-full max-w-3xl">
				<EmptyState
					icon={Stack}
					title="You cannot create services"
					description="Ask an administrator for the service:create permission to add compose stacks."
				/>
			</div>
		);
	}

	function submitSource(e: FormEvent) {
		e.preventDefault();
		const found = validateDraft(draft);
		setErrors(found);
		if (Object.keys(found).length > 0) return;
		previewMutation.mutate(buildPreviewRequest(draft));
	}

	const summary = preview ? summarizePreview(preview.data) : null;
	const busy = previewMutation.isPending || createMutation.isPending;
	const environment = environments.items.find((e) => e.id === draft.environmentId);
	const node = nodes.options.find((n) => n.id === draft.nodeId);
	const nodeOffline = node !== undefined && node.status !== "online";
	const create = (deploy: boolean) => {
		setErrors({});
		createMutation.mutate({ ...buildPreviewRequest(draft), deploy });
	};

	return (
		<div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
			<Breadcrumbs
				items={[
					{ label: "Projects", to: "/projects" },
					{ label: project.data?.name ?? "Project", to: `/projects/${projectId}` },
					{ label: "New compose stack" },
				]}
			/>
			<PageHeader
				title="New compose stack"
				description="A named group of services created from a docker-compose file, deployed together and redeployed from the same source."
			/>

			{step === "source" ? (
				<form
					onSubmit={submitSource}
					noValidate
					className="flex flex-col gap-6"
					aria-label="Compose source"
				>
					{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
					<ComposeSourceForm
						projectId={projectId}
						value={draft}
						errors={errors}
						disabled={busy}
						onChange={patch}
					/>
					<div className="flex items-center justify-between gap-3 border-t pt-4">
						<Button asChild variant="ghost">
							<Link to={`/projects/${projectId}`}>Cancel</Link>
						</Button>
						<Button
							type="submit"
							variant="primary"
							loading={previewMutation.isPending}
							loadingLabel="Reading the file"
							trailingIcon={<ArrowRight className="size-4" weight="bold" />}
						>
							Preview
						</Button>
					</div>
				</form>
			) : null}

			{step === "review" && preview && summary ? (
				<div className="flex flex-col gap-6">
					{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
					<ComposePreviewView preview={preview.data} />
					{nodeOffline ? (
						<FormAlert>
							{node?.name} is {node?.status}. The stack can be created, but its services cannot be
							deployed until the node's agent is connected.
						</FormAlert>
					) : null}
					{summary.secrets > 0 && !can("secret:create") ? (
						<FormAlert>
							This stack creates {summary.secrets} environment{" "}
							{summary.secrets === 1 ? "secret" : "secrets"}, which needs the secret:create
							permission.
						</FormAlert>
					) : null}
					<div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 border-t bg-canvas/90 py-4 backdrop-blur">
						<Button
							variant="ghost"
							disabled={busy}
							leadingIcon={<ArrowLeft className="size-4" weight="bold" />}
							onClick={() => setStep("source")}
						>
							Edit source
						</Button>
						<div className="flex items-center gap-2">
							<Button
								variant="outline"
								disabled={busy || !summary.creatable || !environment}
								loading={createMutation.isPending && createMutation.variables?.deploy === false}
								onClick={() => create(false)}
							>
								Create without deploying
							</Button>
							<Button
								variant="primary"
								disabled={busy || !summary.creatable || nodeOffline || !can("service:deploy")}
								loading={createMutation.isPending && createMutation.variables?.deploy === true}
								loadingLabel="Creating services"
								onClick={() => create(true)}
							>
								Create and deploy
							</Button>
						</div>
					</div>
				</div>
			) : null}

			{step === "done" && result ? (
				<div className="flex flex-col gap-5">
					<DeployProgress
						projectId={projectId}
						environmentId={draft.environmentId}
						services={result.services}
						queued={result.deployments}
						notes={result.notes}
						secretNames={result.secretNames}
						replayed={false}
						onClose={() => void navigate(stackPath(projectId, result.id))}
					/>
					<div className="flex justify-end">
						<Button asChild variant="primary">
							<Link to={stackPath(projectId, result.id)}>Open the stack</Link>
						</Button>
					</div>
				</div>
			) : null}
		</div>
	);
}
