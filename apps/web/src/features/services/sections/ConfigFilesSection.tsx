import { LockKey, Plus } from "@phosphor-icons/react";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Switch } from "@/ui/switch";
import { CodeEditor } from "../CodeEditor";
import {
	byteLength,
	CONFIG_MOUNTS_MAX_BYTES,
	configBytes,
	filePathOf,
	formatKiB,
	MAX_CONFIG_FILES_PER_MOUNT,
	MAX_CONFIG_MOUNTS,
} from "../config-files";
import {
	AddRowButton,
	EmptyHint,
	PathIssues,
	RemoveRowButton,
	useEditor,
	useIssues,
} from "../form-kit";
import { errorsOnly, issuesAt } from "../issues";
import { resolveSecretRefs } from "../secret-refs";
import {
	type ConfigFileRow,
	type ConfigMountRow,
	newRid,
	removeAt,
	replaceAt,
	type SpecForm,
} from "../spec-form";
import type { SectionProps } from "./types";

function SizeMeter({ form }: { form: SpecForm }) {
	const bytes = configBytes(form);
	const ratio = Math.min(1, bytes / CONFIG_MOUNTS_MAX_BYTES);
	const tone = ratio >= 1 ? "bg-danger" : ratio > 0.8 ? "bg-warn" : "bg-accent";
	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex items-baseline justify-between gap-3 text-xs text-muted">
				<span>Total size of all files in this service</span>
				<span className="num text-fg">
					{formatKiB(bytes)} of {CONFIG_MOUNTS_MAX_BYTES / 1024} KiB
				</span>
			</div>
			{/* biome-ignore lint/a11y/useSemanticElements: a styled bar; <meter> cannot be themed consistently across browsers */}
			<div
				role="meter"
				aria-label="Config files size"
				aria-valuemin={0}
				aria-valuemax={CONFIG_MOUNTS_MAX_BYTES}
				aria-valuenow={bytes}
				className="h-1 overflow-hidden rounded-full bg-white/[0.06]"
			>
				<div className={`h-full ${tone}`} style={{ width: `${ratio * 100}%` }} />
			</div>
		</div>
	);
}

function FileEditor({
	mount,
	file,
	mi,
	fi,
	secretName,
	readOnly,
	canCreateSecret,
	onChange,
	onRemove,
}: {
	mount: ConfigMountRow;
	file: ConfigFileRow;
	mi: number;
	fi: number;
	secretName: string;
	readOnly: boolean;
	canCreateSecret: boolean;
	onChange: (next: ConfigFileRow) => void;
	onRemove: () => void;
}) {
	const issues = useIssues();
	const at = `configMounts.${mi}.files.${fi}`;
	const nameBad = errorsOnly(issuesAt(issues, `${at}.name`)).length > 0;
	const contentBad = errorsOnly(issuesAt(issues, `${at}.content`)).length > 0;
	const keptSecret = file.secret && file.stored && file.content === "";
	return (
		<li className="flex flex-col gap-2 border-t pt-3 first:border-t-0 first:pt-0">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<div className="w-56 max-w-full">
					<Input
						mono
						aria-label={`Mount ${mi + 1} file ${fi + 1} name`}
						placeholder="app.conf"
						value={file.name}
						invalid={nameBad}
						disabled={readOnly}
						autoCapitalize="none"
						spellCheck={false}
						autoComplete="off"
						onChange={(e) => onChange({ ...file, name: e.target.value })}
					/>
				</div>
				<div className="flex items-center gap-2 text-xs text-muted">
					<Switch
						aria-label={`Mount ${mi + 1} file ${fi + 1} is a secret`}
						checked={file.secret}
						disabled={readOnly || (!file.secret && !canCreateSecret)}
						onCheckedChange={(secret) => onChange({ ...file, secret })}
					/>
					Secret
				</div>
				{file.name.trim() !== "" && mount.mountPath.trim().startsWith("/") ? (
					<span className="num min-w-0 flex-1 truncate text-xs text-faint">
						{filePathOf(mount.mountPath, file.name.trim())}
					</span>
				) : (
					<span className="flex-1" />
				)}
				{readOnly ? null : (
					<RemoveRowButton label={`Remove file ${fi + 1} of mount ${mi + 1}`} onClick={onRemove} />
				)}
			</div>
			<PathIssues path={`${at}.name`} />
			<CodeEditor
				label={`Mount ${mi + 1} file ${fi + 1} content`}
				value={file.content}
				invalid={contentBad}
				disabled={readOnly}
				placeholder={
					keptSecret
						? `Stored as secret ${secretName}. The content is hidden; type here to replace it.`
						: file.secret
							? "Content of the file"
							: "Content of the file, for example key=value lines or a full nginx.conf"
				}
				onChange={(content) => onChange({ ...file, content })}
			/>
			<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
				{file.secret ? (
					<span className="flex items-center gap-1.5">
						<LockKey aria-hidden className="size-3.5" />
						{keptSecret ? (
							<>
								Stored as secret <span className="num text-fg">{secretName}</span>
							</>
						) : (
							<>
								Will be stored as secret <span className="num text-fg">{secretName}</span> on save.
								It is never kept in the service definition or its revisions.
							</>
						)}
					</span>
				) : (
					<span>Kept in the service definition and visible in revisions.</span>
				)}
				{keptSecret ? null : <span className="num">{formatKiB(byteLength(file.content))}</span>}
			</div>
			<PathIssues path={`${at}.content`} />
			<PathIssues path={at} />
			<PathIssues path={`${at}.secretName`} />
		</li>
	);
}

export function ConfigFilesSection({ form, onChange }: SectionProps) {
	const { readOnly, serviceName, canCreateSecret } = useEditor();
	const issues = useIssues();
	const resolved = resolveSecretRefs(form, serviceName).configMounts;
	const setMount = (mi: number, next: ConfigMountRow) =>
		onChange({ ...form, configMounts: replaceAt(form.configMounts, mi, next) });

	return (
		<div className="flex flex-col gap-5">
			<SectionHeader id="configFiles" />
			{form.configMounts.length === 0 ? (
				<EmptyHint>
					No config files. Add a mount such as /etc/nginx/conf.d and put nginx.conf in it, so the
					service gets its configuration without baking it into the image.
				</EmptyHint>
			) : (
				<ul className="flex flex-col gap-4">
					{form.configMounts.map((m, mi) => (
						<li key={m.rid} className="flex flex-col gap-4 rounded-lg border p-4">
							<div className="flex items-start gap-2">
								<div className="flex min-w-0 flex-1 flex-col gap-1">
									<Input
										mono
										aria-label={`Mount ${mi + 1} path`}
										placeholder="/etc/storefront"
										value={m.mountPath}
										invalid={
											errorsOnly(issuesAt(issues, `configMounts.${mi}.mountPath`)).length > 0
										}
										disabled={readOnly}
										autoCapitalize="none"
										spellCheck={false}
										autoComplete="off"
										onChange={(e) => setMount(mi, { ...m, mountPath: e.target.value })}
									/>
									<PathIssues path={`configMounts.${mi}.mountPath`} />
									<PathIssues path={`configMounts.${mi}`} />
									<PathIssues path={`configMounts.${mi}.files`} />
								</div>
								{readOnly ? null : (
									<RemoveRowButton
										label={`Remove mount ${mi + 1}`}
										onClick={() =>
											onChange({ ...form, configMounts: removeAt(form.configMounts, mi) })
										}
									/>
								)}
							</div>
							<ul className="flex flex-col gap-3">
								{m.files.map((file, fi) => (
									<FileEditor
										key={file.rid}
										mount={m}
										file={file}
										mi={mi}
										fi={fi}
										secretName={resolved[mi]?.files[fi]?.secretName ?? file.secretName}
										readOnly={readOnly}
										canCreateSecret={canCreateSecret}
										onChange={(next) => setMount(mi, { ...m, files: replaceAt(m.files, fi, next) })}
										onRemove={() => setMount(mi, { ...m, files: removeAt(m.files, fi) })}
									/>
								))}
							</ul>
							{readOnly ? null : (
								<Button
									variant="outline"
									size="sm"
									className="self-start"
									disabled={m.files.length >= MAX_CONFIG_FILES_PER_MOUNT}
									leadingIcon={<Plus className="size-3.5" />}
									onClick={() =>
										setMount(mi, {
											...m,
											files: [
												...m.files,
												{
													rid: newRid(),
													name: "",
													content: "",
													secret: false,
													secretName: "",
													stored: false,
												},
											],
										})
									}
								>
									Add file
								</Button>
							)}
						</li>
					))}
				</ul>
			)}
			{readOnly ? null : (
				<AddRowButton
					disabled={form.configMounts.length >= MAX_CONFIG_MOUNTS}
					onClick={() =>
						onChange({
							...form,
							configMounts: [
								...form.configMounts,
								{
									rid: newRid(),
									mountPath: "",
									files: [
										{
											rid: newRid(),
											name: "",
											content: "",
											secret: false,
											secretName: "",
											stored: false,
										},
									],
								},
							],
						})
					}
				>
					Add mount
				</AddRowButton>
			)}
			{form.configMounts.length > 0 ? <SizeMeter form={form} /> : null}
			<PathIssues path="configMounts" />
		</div>
	);
}
