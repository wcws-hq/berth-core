import { UploadSimple } from "@phosphor-icons/react";
import { UPLOAD_MAX_BYTES } from "@wcws/shared";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/cn";

/** What a dropzone asks for: the wording, the size line, and the file types the picker offers (all when left out). */
interface DropzoneFile {
	prompt: string;
	limit: string;
	label: string;
	accept?: string;
}

const SOURCE_ARCHIVE: DropzoneFile = {
	prompt: "Drop a .zip or .tar.gz here",
	limit: `Up to ${UPLOAD_MAX_BYTES / (1024 * 1024)} MiB.`,
	label: "Source archive",
	accept: ".zip,.tar.gz,.tgz,application/zip,application/gzip",
};

/** A drop target that is also a button: keyboard users open the file picker with Enter or Space. */
export function UploadDropzone({
	onFile,
	disabled = false,
	compact = false,
	file: wanted = SOURCE_ARCHIVE,
}: {
	onFile: (file: File) => void;
	disabled?: boolean;
	compact?: boolean;
	file?: DropzoneFile;
}) {
	const inputId = useId();
	const input = useRef<HTMLInputElement>(null);
	const zone = useRef<HTMLDivElement>(null);
	const [dragging, setDragging] = useState(false);

	function pick(files: FileList | null) {
		const file = files?.[0];
		if (file) onFile(file);
		// The same file can be chosen again after a failure.
		if (input.current) input.current.value = "";
	}

	// Native listeners: the zone is a plain container, the real control is the button and the file input.
	useEffect(() => {
		const el = zone.current;
		if (!el) return;
		const over = (e: Event) => {
			e.preventDefault();
			if (!disabled) setDragging(true);
		};
		const leave = () => setDragging(false);
		const drop = (e: DragEvent) => {
			e.preventDefault();
			setDragging(false);
			const file = e.dataTransfer?.files[0];
			if (file && !disabled) onFile(file);
		};
		el.addEventListener("dragover", over);
		el.addEventListener("dragleave", leave);
		el.addEventListener("drop", drop);
		return () => {
			el.removeEventListener("dragover", over);
			el.removeEventListener("dragleave", leave);
			el.removeEventListener("drop", drop);
		};
	}, [disabled, onFile]);

	return (
		<div
			ref={zone}
			className={cn(
				"flex flex-col items-center justify-center rounded-lg border border-dashed text-center transition-colors",
				compact ? "gap-1 px-4 py-5" : "gap-2 px-6 py-10",
				dragging ? "border-accent bg-accent-soft" : "border-line-strong",
				disabled && "opacity-50",
			)}
		>
			<UploadSimple aria-hidden className={cn("text-accent", compact ? "size-5" : "size-6")} />
			<p className="text-[13px] text-fg">
				{wanted.prompt}, or{" "}
				<button
					type="button"
					disabled={disabled}
					className="rounded-xs text-accent underline-offset-4 hover:underline focus-ring"
					onClick={() => input.current?.click()}
				>
					choose a file
				</button>
			</p>
			<p className="text-xs text-muted">{wanted.limit}</p>
			<input
				ref={input}
				id={inputId}
				type="file"
				tabIndex={-1}
				aria-label={wanted.label}
				accept={wanted.accept}
				disabled={disabled}
				className="sr-only"
				onChange={(e) => pick(e.target.files)}
			/>
		</div>
	);
}
