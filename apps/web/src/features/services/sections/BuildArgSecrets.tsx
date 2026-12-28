import { MAX_BUILD_ARG_SECRETS } from "@wcws/shared";
import { SecretPicker } from "@/features/secrets/SecretPicker";
import { Input } from "@/ui/input";
import { AddRowButton, PathIssues, RemoveRowButton, useEditor, useIssues } from "../form-kit";
import { errorsOnly, issuesAt } from "../issues";
import { newRid, removeAt, replaceAt } from "../spec-form";
import type { SectionProps } from "./types";

/**
 * Dockerfile build arguments whose value is an environment secret. The value is read when the build runs and is
 * never stored in the service definition. Shown under the build options and in the Environment section.
 */
export function BuildArgSecrets({ form, onChange }: SectionProps) {
	const { readOnly, environmentId } = useEditor();
	const issues = useIssues();
	return (
		<div className="flex flex-col gap-2" data-testid="build-arg-secrets">
			<span className="text-[13px] font-medium text-fg">Build secrets</span>
			{form.buildArgSecrets.map((row, i) => (
				<div key={row.rid} className="flex flex-col gap-1">
					<div className="grid grid-cols-[minmax(0,1fr)_1.75rem] items-center gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_1.75rem]">
						<Input
							mono
							aria-label={`Build secret ${i + 1} argument name`}
							placeholder="NPM_TOKEN"
							value={row.name}
							disabled={readOnly}
							autoCapitalize="none"
							spellCheck={false}
							onChange={(e) =>
								onChange({
									...form,
									buildArgSecrets: replaceAt(form.buildArgSecrets, i, {
										...row,
										name: e.target.value,
									}),
								})
							}
						/>
						<div className="col-span-2 sm:col-span-1">
							<SecretPicker
								environmentId={environmentId}
								value={row.secretName}
								disabled={readOnly}
								invalid={
									errorsOnly(issuesAt(issues, `source.build.argSecrets.${i}.secretName`)).length > 0
								}
								onChange={(secretName) =>
									onChange({
										...form,
										buildArgSecrets: replaceAt(form.buildArgSecrets, i, { ...row, secretName }),
									})
								}
							/>
						</div>
						{readOnly ? null : (
							<RemoveRowButton
								label={`Remove build secret ${i + 1}`}
								onClick={() =>
									onChange({ ...form, buildArgSecrets: removeAt(form.buildArgSecrets, i) })
								}
							/>
						)}
					</div>
					<PathIssues path={`source.build.argSecrets.${i}.name`} />
					<PathIssues path={`source.build.argSecrets.${i}.secretName`} />
				</div>
			))}
			{readOnly ? null : (
				<AddRowButton
					disabled={form.buildArgSecrets.length >= MAX_BUILD_ARG_SECRETS}
					onClick={() =>
						onChange({
							...form,
							buildArgSecrets: [
								...form.buildArgSecrets,
								{ rid: newRid(), name: "", secretName: "" },
							],
						})
					}
				>
					Add build secret
				</AddRowButton>
			)}
			<p className="text-xs text-muted">
				Builds on a node use the Docker Engine without BuildKit secret mounts, so these values stay
				in the image history. Anyone who can read the image can read them. An image built on the
				same node that runs it is never pushed.
			</p>
		</div>
	);
}
