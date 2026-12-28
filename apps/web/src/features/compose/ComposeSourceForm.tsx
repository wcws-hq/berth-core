import { useMemo } from "react";
import { CodeEditor } from "@/features/services/CodeEditor";
import { NODE_STATUS_TONE } from "@/features/services/nodes";
import { GitProviderPicker } from "@/features/services/pickers";
import { BrowseBranches, BrowseRepositories } from "@/features/services/RepositoryBrowse";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useNodeOptions } from "@/features/services/use-nodes";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";
import { Switch } from "@/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import {
	byteLength,
	type ComposeDraft,
	type DraftErrors,
	MAX_ENV_BYTES,
	stackSlug,
} from "./compose-model";

export interface ComposeSourceFormProps {
	projectId: string;
	value: ComposeDraft;
	errors: DraftErrors;
	disabled: boolean;
	onChange: (patch: Partial<ComposeDraft>) => void;
}

const ENV_PLACEHOLDER = "POSTGRES_PASSWORD=change-me\nAPP_URL=https://shop.example.com";
const YAML_PLACEHOLDER = `services:
  web:
    image: nginx:1.27
    ports: ["80"]
    depends_on: [db]
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
    volumes: ["pgdata:/var/lib/postgresql/data"]
volumes:
  pgdata: {}`;

/** Step one: where the stack lives, where the file comes from, and the variables the file refers to. */
export function ComposeSourceForm({
	projectId,
	value,
	errors,
	disabled,
	onChange,
}: ComposeSourceFormProps) {
	const environments = useEnvironmentsOfProject(projectId);
	const nodes = useNodeOptions();
	const slug = useMemo(() => stackSlug(value.name), [value.name]);

	return (
		<div className="flex flex-col gap-6">
			<div className="grid gap-4 sm:grid-cols-2">
				<Field label="Stack name" required error={errors.name ?? null}>
					<Input
						autoComplete="off"
						placeholder="Shop"
						value={value.name}
						disabled={disabled}
						onChange={(e) => onChange({ name: e.target.value })}
					/>
				</Field>
				<Field label="Environment" required error={errors.environmentId ?? null}>
					{environments.isPending ? (
						<Skeleton className="h-8 w-full" />
					) : (
						<Select
							placeholder={environments.items.length === 0 ? "No environments" : "Select"}
							disabled={disabled || environments.items.length === 0}
							value={value.environmentId}
							options={environments.items.map((e) => ({
								value: e.id,
								label: e.name,
								hint: e.slug,
							}))}
							onValueChange={(environmentId) => onChange({ environmentId })}
						/>
					)}
				</Field>
				<Field
					label="Server or cluster"
					required
					error={errors.nodeId ?? null}
					className="sm:col-span-2"
					helper="Every service of the stack starts here. You can move a service to another node later."
				>
					{nodes.loading ? (
						<Skeleton className="h-8 w-full" />
					) : nodes.available ? (
						<Select
							placeholder="Select where it runs"
							disabled={disabled || nodes.options.length === 0}
							value={value.nodeId}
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
							onValueChange={(nodeId) => onChange({ nodeId })}
						/>
					) : (
						<Input
							mono
							placeholder="nod_..."
							autoComplete="off"
							value={value.nodeId}
							disabled={disabled}
							onChange={(e) => onChange({ nodeId: e.target.value })}
						/>
					)}
				</Field>
			</div>

			<Tabs
				value={value.sourceKind}
				onValueChange={(next) => onChange({ sourceKind: next === "git" ? "git" : "paste" })}
			>
				<TabsList aria-label="Compose source">
					<TabsTrigger value="paste">Paste YAML</TabsTrigger>
					<TabsTrigger value="git">Git repository</TabsTrigger>
				</TabsList>
				<TabsContent value="paste" className="pt-4">
					<Field
						label="docker-compose.yml"
						required
						error={errors.yaml ?? null}
						helper="Published images only. Use a git repository when a service has a build section."
					>
						<CodeEditor
							label="docker-compose.yml"
							value={value.yaml}
							onChange={(yaml) => onChange({ yaml })}
							disabled={disabled}
							invalid={errors.yaml !== undefined}
							placeholder={YAML_PLACEHOLDER}
							minLines={12}
							maxLines={26}
						/>
					</Field>
				</TabsContent>
				<TabsContent value="git" className="grid gap-4 pt-4 sm:grid-cols-2">
					<Field
						label="Git provider"
						required
						error={errors.gitProviderId ?? null}
						helper="The compose file is read through the provider API with its token, and only from the provider's own host. Pick a provider to browse its repositories."
						className="sm:col-span-2"
					>
						<GitProviderPicker
							noneLabel="Select a provider"
							value={value.gitProviderId}
							disabled={disabled}
							onChange={(gitProviderId) => onChange({ gitProviderId })}
						/>
					</Field>
					<Field
						label="Repository URL"
						required
						error={errors.repoUrl ?? null}
						className="sm:col-span-2"
					>
						<div className="flex items-start gap-2">
							<div className="min-w-0 flex-1">
								<Input
									mono
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									placeholder="https://github.com/acme/shop.git"
									value={value.repoUrl}
									disabled={disabled}
									onChange={(e) => onChange({ repoUrl: e.target.value })}
								/>
							</div>
							<BrowseRepositories
								providerId={value.gitProviderId}
								disabled={disabled}
								onPick={(repository) =>
									onChange({
										repoUrl: repository.cloneUrl,
										ref: repository.defaultBranch || "main",
									})
								}
							/>
						</div>
					</Field>
					<Field label="Branch, tag or commit" required error={errors.ref ?? null}>
						<div className="flex items-start gap-2">
							<div className="min-w-0 flex-1">
								<Input
									mono
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									value={value.ref}
									disabled={disabled}
									onChange={(e) => onChange({ ref: e.target.value })}
								/>
							</div>
							<BrowseBranches
								providerId={value.gitProviderId}
								repoUrl={value.repoUrl}
								disabled={disabled}
								onPick={(ref) => onChange({ ref })}
							/>
						</div>
					</Field>
					<Field
						label="Compose file path"
						required
						error={errors.composePath ?? null}
						helper="Services with a build section are built from this repository. Contexts resolve relative to this file."
					>
						<Input
							mono
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							value={value.composePath}
							disabled={disabled}
							onChange={(e) => onChange({ composePath: e.target.value })}
						/>
					</Field>
				</TabsContent>
			</Tabs>

			<Field
				label="Environment variables"
				error={errors.envText ?? null}
				helper={
					<>
						The stack's <span className="num">.env</span>: values for{" "}
						<span className="num">$&#123;VAR&#125;</span> references and for{" "}
						<span className="num">env_file: .env</span>. Credentials become environment secrets and
						are shown masked afterwards. {byteLength(value.envText).toLocaleString()} of{" "}
						{MAX_ENV_BYTES.toLocaleString()} bytes.
					</>
				}
			>
				<CodeEditor
					label="Stack environment variables"
					value={value.envText}
					onChange={(envText) => onChange({ envText })}
					disabled={disabled}
					invalid={errors.envText !== undefined}
					placeholder={ENV_PLACEHOLDER}
					minLines={4}
					maxLines={14}
				/>
			</Field>

			<div className="flex items-start justify-between gap-6 border-t pt-4">
				<div>
					<label htmlFor="compose-prefix" className="text-[13px] font-medium text-fg">
						Prefix service names with the stack name
					</label>
					<p className="mt-0.5 text-xs text-muted">
						{value.prefixNames ? (
							<>
								A service called <span className="num">web</span> becomes{" "}
								<span className="num">{slug}-web</span>, so two stacks never collide in one
								environment.
							</>
						) : (
							"Services keep the names from the file. Creating fails if one already exists in the environment."
						)}
					</p>
				</div>
				<Switch
					id="compose-prefix"
					checked={value.prefixNames}
					disabled={disabled}
					onCheckedChange={(prefixNames) => onChange({ prefixNames })}
				/>
			</div>
		</div>
	);
}
