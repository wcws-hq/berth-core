import { File, Folder } from "@phosphor-icons/react";
import type { UploadSummary } from "@wcws/shared";
import { formatBytes } from "@/features/runtime/metrics-model";
import { previewSummary } from "./upload-model";

type Archive = Pick<UploadSummary, "entries" | "preview" | "detected">;

const FOUND_LABELS: readonly { key: "dockerfile" | "packageJson" | "indexHtml"; label: string }[] =
	[
		{ key: "dockerfile", label: "Dockerfile" },
		{ key: "packageJson", label: "package.json" },
		{ key: "indexHtml", label: "index.html" },
	];

/** The top of an archive as the API listed it, with what was recognised inside. */
export function ArchivePreview({ archive }: { archive: Archive }) {
	const { files, folders, hidden } = previewSummary(archive);
	const found = FOUND_LABELS.filter((f) => archive.detected[f.key]);
	return (
		<div className="flex flex-col gap-2">
			<p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
				<span className="num">
					{archive.entries} {archive.entries === 1 ? "entry" : "entries"}
				</span>
				{found.length > 0 ? (
					<span>
						Found{" "}
						{found.map((f, i) => (
							<span key={f.key}>
								{i > 0 ? ", " : ""}
								<span className="num text-fg">{f.label}</span>
							</span>
						))}
					</span>
				) : (
					<span>No Dockerfile, package.json or index.html at the top level</span>
				)}
				{archive.detected.rootDir ? (
					<span>
						Everything sits in <span className="num text-fg">{archive.detected.rootDir}</span>
					</span>
				) : null}
			</p>
			<ul
				aria-label={`Archive contents: ${files} files and ${folders} folders shown`}
				className="max-h-56 overflow-y-auto rounded-md border bg-surface-1/40 py-1"
			>
				{archive.preview.map((p) => (
					<li
						key={p.path}
						className="flex items-center gap-2 px-3 py-1 text-xs text-muted odd:bg-white/[0.015]"
					>
						{p.dir ? (
							<Folder aria-hidden className="size-3.5 shrink-0 text-faint" />
						) : (
							<File aria-hidden className="size-3.5 shrink-0 text-faint" />
						)}
						<span className="num min-w-0 flex-1 truncate text-fg" title={p.path}>
							{p.path}
						</span>
						{p.dir ? null : <span className="num shrink-0 text-faint">{formatBytes(p.size)}</span>}
					</li>
				))}
			</ul>
			{hidden > 0 ? (
				<p className="text-xs text-faint">
					<span className="num">{hidden}</span> more {hidden === 1 ? "entry" : "entries"} not shown
				</p>
			) : null}
		</div>
	);
}
