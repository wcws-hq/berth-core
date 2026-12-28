import { ClipboardText, Lock } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { SecretPicker } from "@/features/secrets/SecretPicker";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { looksSecret } from "../env-secret";
import {
	AddRowButton,
	EmptyHint,
	PathIssues,
	RemoveRowButton,
	useEditor,
	useIssues,
} from "../form-kit";
import { errorsOnly, issuesAt } from "../issues";
import { mergeEnvRows, newKv, newRid, removeAt, replaceAt } from "../spec-form";
import { BuildArgSecrets } from "./BuildArgSecrets";
import { DotenvImportDialog } from "./DotenvImportDialog";
import { LinkedDatabases } from "./LinkedDatabases";
import type { SectionProps } from "./types";

export function EnvironmentSection({ form, onChange }: SectionProps) {
	const { readOnly, environmentId } = useEditor();
	const issues = useIssues();
	const [importing, setImporting] = useState(false);
	const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
	const toggleShown = (rid: string) =>
		setShown((prev) => {
			const next = new Set(prev);
			if (!next.delete(rid)) next.add(rid);
			return next;
		});
	const existingKeys = useMemo(() => new Set(form.env.map((r) => r.key.trim())), [form.env]);

	return (
		<div className="flex flex-col gap-8">
			<div className="flex flex-col gap-5">
				<SectionHeader
					id="environment"
					title="Environment variables"
					actions={
						readOnly ? null : (
							<Button
								variant="tint"
								size="sm"
								onClick={() => setImporting(true)}
								leadingIcon={<ClipboardText className="size-3.5" />}
							>
								Paste .env
							</Button>
						)
					}
				/>
				{form.env.length === 0 ? (
					<EmptyHint>
						No variables yet. Add them one by one or paste a whole .env file, for example NODE_ENV,
						LOG_LEVEL or API_BASE_URL.
					</EmptyHint>
				) : (
					<div className="flex flex-col gap-2">
						{form.env.map((row, i) => {
							const rowIssues = [
								...issuesAt(issues, `env.${i}.key`),
								...issuesAt(issues, `env.${i}.value`),
							];
							const bad = errorsOnly(rowIssues).length > 0;
							const secretLike = looksSecret(row.key);
							const masked = secretLike && !shown.has(row.rid);
							return (
								<div key={row.rid} className="flex flex-col gap-1">
									<div className="grid grid-cols-[minmax(0,1fr)_1.75rem] items-center gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_1.75rem]">
										<Input
											mono
											aria-label={`Variable ${i + 1} name`}
											placeholder="LOG_LEVEL"
											value={row.key}
											invalid={bad}
											disabled={readOnly}
											autoCapitalize="none"
											spellCheck={false}
											wrapperClassName="max-sm:col-start-1 max-sm:row-start-1"
											onChange={(e) =>
												onChange({
													...form,
													env: replaceAt(form.env, i, { ...row, key: e.target.value }),
												})
											}
										/>
										<Input
											mono
											aria-label={`Variable ${i + 1} value`}
											placeholder="info"
											value={row.value}
											invalid={bad}
											disabled={readOnly}
											spellCheck={false}
											type={masked ? "password" : "text"}
											autoComplete={secretLike ? "new-password" : "off"}
											wrapperClassName="col-span-2 sm:col-span-1"
											trailing={
												secretLike && row.value !== "" ? (
													<button
														type="button"
														className="text-xs text-muted hover:text-fg"
														aria-pressed={!masked}
														onClick={() => toggleShown(row.rid)}
													>
														{masked ? "Show" : "Hide"}
													</button>
												) : undefined
											}
											onChange={(e) =>
												onChange({
													...form,
													env: replaceAt(form.env, i, { ...row, value: e.target.value }),
												})
											}
										/>
										{readOnly ? null : (
											<span className="max-sm:col-start-2 max-sm:row-start-1">
												<RemoveRowButton
													label={`Remove variable ${i + 1}`}
													onClick={() => onChange({ ...form, env: removeAt(form.env, i) })}
												/>
											</span>
										)}
									</div>
									<PathIssues path={`env.${i}.key`} />
									<PathIssues path={`env.${i}.value`} />
									{secretLike && row.value !== "" ? (
										<p className="text-xs text-muted">
											This looks like a secret. Bind it as a secret below instead, so it is stored
											encrypted and kept out of the service definition.
										</p>
									) : null}
								</div>
							);
						})}
					</div>
				)}
				{readOnly ? null : (
					<AddRowButton onClick={() => onChange({ ...form, env: [...form.env, newKv()] })}>
						Add variable
					</AddRowButton>
				)}
				<PathIssues path="env" />
			</div>

			<div className="flex flex-col gap-5 border-t pt-8">
				<SectionHeader
					id="secrets"
					description="Bind a secret to an environment variable. The value is decrypted only when the workload is deployed and never stored in the service definition."
				/>
				{form.secretEnv.length === 0 ? (
					<EmptyHint>
						No secrets bound. Add one to expose, for example, DATABASE_URL from the secret
						storefront-db-url.
					</EmptyHint>
				) : (
					<div className="flex flex-col gap-2">
						<div
							aria-hidden
							className="eyebrow hidden gap-2 sm:grid sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_1.75rem]"
						>
							<span>Variable</span>
							<span>Secret</span>
							<span />
						</div>
						{form.secretEnv.map((row, i) => (
							<div key={row.rid} className="flex flex-col gap-1">
								<div className="grid grid-cols-[minmax(0,1fr)_1.75rem] items-center gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_1.75rem]">
									<Input
										mono
										aria-label={`Secret binding ${i + 1} variable name`}
										placeholder="DATABASE_URL"
										value={row.name}
										disabled={readOnly}
										autoCapitalize="none"
										spellCheck={false}
										wrapperClassName="max-sm:col-start-1 max-sm:row-start-1"
										onChange={(e) =>
											onChange({
												...form,
												secretEnv: replaceAt(form.secretEnv, i, { ...row, name: e.target.value }),
											})
										}
									/>
									<div className="col-span-2 sm:col-span-1">
										{row.value !== undefined ? (
											<p className="flex h-8 items-center gap-2 rounded-md border border-line-strong bg-surface-1 px-2.5 text-[13px] text-muted">
												<Lock aria-hidden className="size-3.5 shrink-0 text-faint" weight="fill" />
												<span className="truncate">
													Saved as a new secret when the service is created
												</span>
											</p>
										) : (
											<SecretPicker
												environmentId={environmentId}
												value={row.secretName}
												disabled={readOnly}
												invalid={
													errorsOnly(issuesAt(issues, `secretEnv.${i}.secretName`)).length > 0
												}
												onChange={(secretName) =>
													onChange({
														...form,
														secretEnv: replaceAt(form.secretEnv, i, { ...row, secretName }),
													})
												}
											/>
										)}
									</div>
									{readOnly ? null : (
										<span className="max-sm:col-start-2 max-sm:row-start-1">
											<RemoveRowButton
												label={`Remove secret binding ${i + 1}`}
												onClick={() =>
													onChange({ ...form, secretEnv: removeAt(form.secretEnv, i) })
												}
											/>
										</span>
									)}
								</div>
								<PathIssues path={`secretEnv.${i}.name`} />
								<PathIssues path={`secretEnv.${i}.secretName`} />
								<PathIssues path={`secretEnv.${i}.value`} />
							</div>
						))}
					</div>
				)}
				{readOnly ? null : (
					<AddRowButton
						onClick={() =>
							onChange({
								...form,
								secretEnv: [...form.secretEnv, { rid: newRid(), name: "", secretName: "" }],
							})
						}
					>
						Bind a secret
					</AddRowButton>
				)}
				<PathIssues path="secretEnv" />
			</div>

			{form.sourceType !== "image" && form.buildType === "dockerfile" ? (
				<div className="flex flex-col gap-5 border-t pt-8">
					<BuildArgSecrets form={form} onChange={onChange} />
				</div>
			) : null}

			<LinkedDatabases form={form} onChange={onChange} />

			<DotenvImportDialog
				open={importing}
				onOpenChange={setImporting}
				existingKeys={existingKeys}
				onImport={(entries) => onChange({ ...form, env: mergeEnvRows(form.env, entries) })}
			/>
		</div>
	);
}
