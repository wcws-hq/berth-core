import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { AddRowButton, PathIssues, RemoveRowButton, SpecField, useEditor } from "../form-kit";
import { type BuildType, newKv, removeAt, replaceAt } from "../spec-form";
import { BuildArgSecrets } from "./BuildArgSecrets";
import type { SectionProps } from "./types";

const BUILD_OPTIONS = [
	{ value: "dockerfile", label: "Dockerfile" },
	{ value: "nixpacks", label: "Nixpacks (detects the language)" },
	{ value: "static", label: "Static site" },
] as const;

/** How a source that is built on the node (Git or an uploaded archive) becomes an image. Grid children. */
export function BuildOptions({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	return (
		<>
			<SpecField path="source.build.type" label="Build with">
				<Select
					options={BUILD_OPTIONS}
					value={form.buildType}
					disabled={readOnly}
					onValueChange={(v) => onChange({ ...form, buildType: v as BuildType })}
				/>
			</SpecField>
			{form.buildType === "dockerfile" ? (
				<>
					<SpecField path="source.build.dockerfilePath" label="Dockerfile path">
						<Input
							mono
							value={form.dockerfilePath}
							disabled={readOnly}
							autoComplete="off"
							onChange={(e) => onChange({ ...form, dockerfilePath: e.target.value })}
						/>
					</SpecField>
					<SpecField
						path="source.build.target"
						label="Build target"
						helper="Stage to build in a multi-stage Dockerfile. Empty builds the last stage."
					>
						<Input
							mono
							value={form.buildTarget}
							disabled={readOnly}
							placeholder="production"
							autoComplete="off"
							spellCheck={false}
							onChange={(e) => onChange({ ...form, buildTarget: e.target.value })}
						/>
					</SpecField>
					<div className="flex flex-col gap-2 sm:col-span-2">
						<span className="text-[13px] font-medium text-fg">Build arguments</span>
						{form.buildArgs.map((row, i) => (
							<div key={row.rid} className="flex flex-col gap-1">
								<div className="flex items-center gap-2">
									<Input
										mono
										aria-label={`Build argument ${i + 1} name`}
										placeholder="NODE_VERSION"
										value={row.key}
										disabled={readOnly}
										onChange={(e) =>
											onChange({
												...form,
												buildArgs: replaceAt(form.buildArgs, i, {
													...row,
													key: e.target.value,
												}),
											})
										}
									/>
									<Input
										mono
										aria-label={`Build argument ${i + 1} value`}
										placeholder="22"
										value={row.value}
										disabled={readOnly}
										onChange={(e) =>
											onChange({
												...form,
												buildArgs: replaceAt(form.buildArgs, i, {
													...row,
													value: e.target.value,
												}),
											})
										}
									/>
									{readOnly ? null : (
										<RemoveRowButton
											label={`Remove build argument ${i + 1}`}
											onClick={() => onChange({ ...form, buildArgs: removeAt(form.buildArgs, i) })}
										/>
									)}
								</div>
								<PathIssues path={`source.build.args.${i}.key`} />
								<PathIssues path={`source.build.args.${i}.value`} />
							</div>
						))}
						{readOnly ? null : (
							<AddRowButton
								onClick={() => onChange({ ...form, buildArgs: [...form.buildArgs, newKv()] })}
							>
								Add build argument
							</AddRowButton>
						)}
						<p className="text-xs text-muted">
							Build arguments are not secret: they can end up in image layers. Use a build secret
							for a token.
						</p>
					</div>
					<div className="sm:col-span-2">
						<BuildArgSecrets form={form} onChange={onChange} />
					</div>
				</>
			) : null}
			{form.buildType === "static" ? (
				<SpecField path="source.build.publishDir" label="Publish directory">
					<Input
						mono
						value={form.publishDir}
						disabled={readOnly}
						autoComplete="off"
						onChange={(e) => onChange({ ...form, publishDir: e.target.value })}
					/>
				</SpecField>
			) : null}
		</>
	);
}
