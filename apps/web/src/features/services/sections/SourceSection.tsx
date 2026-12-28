import { useId } from "react";
import { Input, Textarea } from "@/ui/input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { SectionHeader } from "@/ui/section-header";
import { SpecField, useEditor } from "../form-kit";
import { GitProviderPicker, RegistryPicker } from "../pickers";
import { BrowseBranches, BrowseRepositories } from "../RepositoryBrowse";
import type { SourceType } from "../spec-form";
import { BuildOptions } from "./BuildOptions";
import type { SectionProps } from "./types";
import { UploadSource } from "./UploadSource";

const WATCH_PATHS_HELP =
	"One glob per line (up to 32). Empty means every push deploys. Otherwise a push deploys only when a changed file matches. * matches within one folder, ** any depth, and a pattern without a slash matches at any depth. Providers that do not report changed files always deploy.";

export function SourceSection({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	const radioName = useId();
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="source" />
			<RadioGroup
				aria-label="Source type"
				name={radioName}
				value={form.sourceType}
				disabled={readOnly}
				onValueChange={(v) => onChange({ ...form, sourceType: v as SourceType })}
				className="sm:grid-cols-3"
			>
				<RadioItem
					value="image"
					label="Container image"
					description="Pull from Docker Hub, GHCR or a private registry."
				/>
				<RadioItem
					value="git"
					label="Git repository"
					description="Clone over HTTPS and build with a Dockerfile, Nixpacks or as a static site."
				/>
				<RadioItem
					value="upload"
					label="Upload"
					description="Drop a .zip or .tar.gz of your project and build it the same way."
				/>
			</RadioGroup>

			{form.sourceType === "image" ? (
				<div className="grid gap-5 sm:grid-cols-2">
					<SpecField
						path="source.image"
						label="Image"
						required
						helper="Pin a version tag or digest, for example nginx:1.27."
						className="sm:col-span-2"
					>
						<Input
							mono
							value={form.image}
							disabled={readOnly}
							placeholder="ghcr.io/halloran-supply/storefront-api:2.14.0"
							autoComplete="off"
							spellCheck={false}
							onChange={(e) => onChange({ ...form, image: e.target.value })}
						/>
					</SpecField>
					<SpecField
						path="source.registryId"
						label="Registry credentials"
						helper="Only for private images. Leave empty for public ones."
					>
						<RegistryPicker
							value={form.registryId}
							disabled={readOnly}
							onChange={(registryId) => onChange({ ...form, registryId })}
						/>
					</SpecField>
				</div>
			) : form.sourceType === "upload" ? (
				<UploadSource form={form} onChange={onChange} />
			) : (
				<div className="grid gap-5 sm:grid-cols-2">
					<SpecField
						path="source.gitProviderId"
						label="Git provider"
						helper="Optional for public repositories. Choose one to browse its repositories and to clone private ones."
						className="sm:col-span-2"
					>
						<GitProviderPicker
							value={form.gitProviderId}
							disabled={readOnly}
							onChange={(gitProviderId) => onChange({ ...form, gitProviderId })}
						/>
					</SpecField>
					<SpecField
						path="source.repoUrl"
						label="Repository URL"
						required
						helper="HTTPS only."
						className="sm:col-span-2"
					>
						<div className="flex items-start gap-2">
							<div className="min-w-0 flex-1">
								<Input
									mono
									value={form.repoUrl}
									disabled={readOnly}
									placeholder="https://github.com/halloran-supply/storefront.git"
									autoComplete="off"
									spellCheck={false}
									onChange={(e) => onChange({ ...form, repoUrl: e.target.value })}
								/>
							</div>
							<BrowseRepositories
								providerId={form.gitProviderId}
								disabled={readOnly}
								onPick={(repository) =>
									onChange({
										...form,
										repoUrl: repository.cloneUrl,
										ref: repository.defaultBranch || "main",
									})
								}
							/>
						</div>
					</SpecField>
					<SpecField path="source.ref" label="Branch, tag or commit" required>
						<div className="flex items-start gap-2">
							<div className="min-w-0 flex-1">
								<Input
									mono
									value={form.ref}
									disabled={readOnly}
									autoComplete="off"
									spellCheck={false}
									onChange={(e) => onChange({ ...form, ref: e.target.value })}
								/>
							</div>
							<BrowseBranches
								providerId={form.gitProviderId}
								repoUrl={form.repoUrl}
								disabled={readOnly}
								onPick={(ref) => onChange({ ...form, ref })}
							/>
						</div>
					</SpecField>
					<SpecField
						path="source.rootDir"
						label="Root directory"
						helper="Relative to the repository root."
					>
						<Input
							mono
							value={form.rootDir}
							disabled={readOnly}
							autoComplete="off"
							spellCheck={false}
							onChange={(e) => onChange({ ...form, rootDir: e.target.value })}
						/>
					</SpecField>
					<BuildOptions form={form} onChange={onChange} />
					<SpecField
						path="source.watchPaths"
						label="Watch paths"
						helper={WATCH_PATHS_HELP}
						className="sm:col-span-2"
					>
						<Textarea
							mono
							rows={3}
							value={form.watchPaths}
							disabled={readOnly}
							placeholder={"src/**\npackage.json"}
							spellCheck={false}
							onChange={(e) => onChange({ ...form, watchPaths: e.target.value })}
						/>
					</SpecField>
				</div>
			)}
		</div>
	);
}
