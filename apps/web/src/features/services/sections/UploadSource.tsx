import { CheckCircle, WarningCircle, X } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useReducer, useRef } from "react";
import { formatBytes } from "@/features/runtime/metrics-model";
import { absoluteTime } from "@/features/services/format";
import { ArchivePreview } from "@/features/uploads/ArchivePreview";
import { UploadDropzone } from "@/features/uploads/UploadDropzone";
import { type ArchiveUpload, UploadError, uploadArchive } from "@/features/uploads/upload-client";
import {
	applyUploadToForm,
	checkArchiveFile,
	IDLE_UPLOAD,
	uploadLabel,
	uploadPercent,
	uploadReducer,
} from "@/features/uploads/upload-model";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { PathIssues, SpecField, useEditor } from "../form-kit";
import { BuildOptions } from "./BuildOptions";
import type { SectionProps } from "./types";

function ProgressBar({ percent, label }: { percent: number; label: string }) {
	return (
		<div
			role="progressbar"
			aria-label="Upload progress"
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={percent}
			aria-valuetext={label}
			className="h-1.5 overflow-hidden rounded-full bg-white/[0.08]"
		>
			<div
				className="h-full rounded-full bg-accent transition-[width] duration-150 ease-out"
				style={{ width: `${percent}%` }}
			/>
		</div>
	);
}

/** The archive of an existing upload source: what is stored, with its preview. */
function StoredArchive({ uploadId }: { uploadId: string }) {
	const trpc = useTRPC();
	const query = useQuery(trpc.upload.get.queryOptions({ id: uploadId }));
	if (query.isPending) return <Skeleton className="h-24 w-full" />;
	if (query.isError) {
		return (
			<p role="alert" className="flex items-start gap-1.5 text-xs text-danger">
				<WarningCircle aria-hidden weight="fill" className="mt-px size-3.5 shrink-0" />
				{apiError(query.error).code === "NOT_FOUND"
					? "This archive is no longer stored. Upload it again."
					: apiError(query.error).message}
			</p>
		);
	}
	const a = query.data;
	return (
		<div className="flex flex-col gap-3">
			<p className="text-[13px] text-fg">
				<span className="num">{a.filename ?? a.id}</span>
				<span className="text-muted">
					, {a.format}, {formatBytes(a.size)}, uploaded {absoluteTime(a.createdAt)}
				</span>
			</p>
			<ArchivePreview archive={a} />
		</div>
	);
}

/** Upload source: pick or drop an archive, watch it upload, check what was found, set the build. */
export function UploadSource({ form, onChange }: SectionProps) {
	const { readOnly } = useEditor();
	const [state, dispatch] = useReducer(uploadReducer, IDLE_UPLOAD);
	const current = useRef<ArchiveUpload | null>(null);
	const latestForm = useRef(form);
	latestForm.current = form;
	// A replacement keeps the build options already chosen for the service.
	const hadArchive = form.uploadId !== "";

	useEffect(() => () => current.current?.abort(), []);

	async function send(file: File) {
		const problem = checkArchiveFile(file);
		dispatch({ type: "start", fileName: file.name, total: file.size });
		if (problem) {
			dispatch({ type: "fail", message: problem });
			return;
		}
		const running = uploadArchive(file, (loaded, total) =>
			dispatch({ type: "progress", loaded, total }),
		);
		current.current = running;
		try {
			const summary = await running.result;
			dispatch({ type: "succeed", summary });
			onChange(
				applyUploadToForm(latestForm.current, summary, file.name, { keepBuild: hadArchive }),
			);
		} catch (e) {
			dispatch({
				type: "fail",
				message: e instanceof UploadError ? e.message : "The upload failed.",
			});
		} finally {
			if (current.current === running) current.current = null;
		}
	}

	const uploading = state.phase === "uploading";

	return (
		<div className="flex flex-col gap-6">
			<div className="flex flex-col gap-3">
				<span className="text-[13px] font-medium text-fg">Archive</span>
				{uploading ? (
					<div className="flex flex-col gap-2 rounded-lg border px-4 py-4">
						<div className="flex items-center justify-between gap-3 text-[13px]">
							<span className="num min-w-0 truncate text-fg">{state.fileName}</span>
							<span className="num shrink-0 text-muted">{uploadPercent(state)}%</span>
						</div>
						<ProgressBar percent={uploadPercent(state)} label={uploadLabel(state)} />
						<div className="flex items-center justify-between gap-3">
							<span role="status" aria-live="polite" className="num text-xs text-muted">
								{uploadLabel(state)}
							</span>
							<Button
								size="sm"
								variant="ghost"
								leadingIcon={<X className="size-3.5" />}
								onClick={() => current.current?.abort()}
							>
								Cancel
							</Button>
						</div>
					</div>
				) : readOnly ? null : (
					<UploadDropzone
						onFile={(f) => void send(f)}
						compact={hadArchive || state.phase !== "idle"}
					/>
				)}
				{state.phase === "failed" ? (
					<p role="alert" className="flex items-start gap-1.5 text-[13px] text-danger">
						<WarningCircle aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
						<span>
							{state.fileName ? <span className="num">{state.fileName}: </span> : null}
							{state.message}
						</span>
					</p>
				) : null}
				<PathIssues path="source.uploadId" />
			</div>

			{state.phase === "done" ? (
				<div className="flex flex-col gap-3">
					<p className="flex items-center gap-2 text-[13px] text-fg">
						<CheckCircle aria-hidden weight="fill" className="size-4 text-success" />
						<span className="num">{state.fileName}</span>
						<span className="text-muted">
							, {state.summary.format}, {formatBytes(state.summary.size)}
						</span>
					</p>
					<ArchivePreview archive={state.summary} />
				</div>
			) : !uploading && form.uploadId !== "" && state.phase !== "failed" ? (
				<StoredArchive uploadId={form.uploadId} />
			) : null}

			<div className="grid gap-5 sm:grid-cols-2">
				<SpecField
					path="source.rootDir"
					label="Root directory"
					helper="Relative to the top of the archive. Filled in when everything sits in one folder."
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
			</div>
		</div>
	);
}
