import { UPLOAD_MAX_BYTES, type UploadSummary } from "@wcws/shared";
import type { BuildType, SpecForm } from "@/features/services/spec-form";

/* ---------------------------------------------------------------- the file */

const ARCHIVE_NAME = /\.(zip|tar\.gz|tgz)$/i;

const MIB = 1024 * 1024;

/**
 * Why a file is not worth sending, or null. The API repeats every check and also looks at the content, so this
 * only saves a round trip for the obvious cases.
 */
export function checkArchiveFile(file: { name: string; size: number }): string | null {
	if (!ARCHIVE_NAME.test(file.name)) return "Only .zip and .tar.gz archives are accepted.";
	if (file.size === 0) return "The file is empty.";
	if (file.size > UPLOAD_MAX_BYTES) {
		return `The archive is larger than ${UPLOAD_MAX_BYTES / MIB} MiB.`;
	}
	return null;
}

/* ---------------------------------------------------------------- progress */

export type UploadState =
	| { phase: "idle" }
	| {
			phase: "uploading";
			fileName: string;
			loaded: number;
			total: number;
			/** All bytes are sent and the server is reading the archive. */
			checking: boolean;
	  }
	| { phase: "done"; fileName: string; summary: UploadSummary }
	| { phase: "failed"; fileName: string; message: string };

export type UploadAction =
	| { type: "start"; fileName: string; total: number }
	| { type: "progress"; loaded: number; total: number }
	| { type: "succeed"; summary: UploadSummary }
	| { type: "fail"; message: string }
	| { type: "reset" };

export const IDLE_UPLOAD: UploadState = { phase: "idle" };

export function uploadReducer(state: UploadState, action: UploadAction): UploadState {
	switch (action.type) {
		case "start":
			return {
				phase: "uploading",
				fileName: action.fileName,
				loaded: 0,
				total: action.total,
				checking: false,
			};
		case "progress": {
			// Late events after a result, or a stale upload, must not revive the bar.
			if (state.phase !== "uploading") return state;
			const total = action.total > 0 ? action.total : state.total;
			const loaded = Math.min(Math.max(action.loaded, state.loaded), total);
			return { ...state, loaded, total, checking: loaded >= total };
		}
		case "succeed":
			return {
				phase: "done",
				fileName: state.phase === "uploading" ? state.fileName : "",
				summary: action.summary,
			};
		case "fail":
			return {
				phase: "failed",
				fileName: state.phase === "uploading" ? state.fileName : "",
				message: action.message,
			};
		case "reset":
			return IDLE_UPLOAD;
	}
}

/** 0 to 100. Stays below 100 until the server has accepted the archive. */
export function uploadPercent(state: UploadState): number {
	if (state.phase === "done") return 100;
	if (state.phase !== "uploading" || state.total <= 0) return 0;
	return Math.min(99, Math.floor((state.loaded / state.total) * 100));
}

/** "12.4 of 80.0 MiB" while sending, "Checking the archive" once every byte is out. */
export function uploadLabel(state: UploadState): string {
	if (state.phase !== "uploading") return "";
	if (state.checking) return "Checking the archive";
	return `${formatMiB(state.loaded)} of ${formatMiB(state.total)} MiB`;
}

const formatMiB = (bytes: number): string => (bytes / MIB).toFixed(1);

/* ------------------------------------------------------------------ errors */

/**
 * The text to show for a rejected upload: the API's own reason (`{ "error": "..." }`) when it sent one,
 * otherwise something that matches the status.
 */
export function uploadErrorMessage(status: number, body: unknown): string {
	if (typeof body === "object" && body !== null && "error" in body) {
		const reason = body.error;
		if (typeof reason === "string" && reason.trim() !== "") return reason;
	}
	if (status === 0)
		return "The upload did not reach the server. Check your connection and try again.";
	if (status === 401) return "Your session ended. Sign in again to upload.";
	if (status === 403) return "You do not have permission to upload archives.";
	if (status === 413) return `The archive is larger than ${UPLOAD_MAX_BYTES / MIB} MiB.`;
	if (status === 429) return "Too many uploads. Wait a moment and try again.";
	return "The upload failed.";
}

/* ----------------------------------------------------------------- mapping */

/** How the archive is most likely built, from what the API found inside. */
export function suggestedBuildType(detected: UploadSummary["detected"]): BuildType {
	if (detected.dockerfile) return "dockerfile";
	if (detected.packageJson) return "nixpacks";
	if (detected.indexHtml) return "static";
	return "dockerfile";
}

/**
 * The form fields an accepted upload sets: the archive id, a root directory when everything sits in one folder
 * and a build type that fits the contents. A replacement upload on an existing service keeps the build options
 * the user already chose (`keepBuild`).
 */
export function applyUploadToForm(
	form: SpecForm,
	summary: UploadSummary,
	fileName: string,
	options: { keepBuild: boolean },
): SpecForm {
	const next: SpecForm = {
		...form,
		sourceType: "upload",
		uploadId: summary.uploadId,
		uploadFilename: fileName,
	};
	if (options.keepBuild) return next;
	return {
		...next,
		rootDir: summary.detected.rootDir ?? ".",
		buildType: suggestedBuildType(summary.detected),
	};
}

/** "3 files, 2 folders" for the preview header, and how many entries the preview leaves out. */
export function previewSummary(summary: Pick<UploadSummary, "entries" | "preview">): {
	files: number;
	folders: number;
	hidden: number;
} {
	const folders = summary.preview.filter((p) => p.dir).length;
	return {
		files: summary.preview.length - folders,
		folders,
		hidden: Math.max(0, summary.entries - summary.preview.length),
	};
}

/* -------------------------------------------------------------- management */

/** Why an archive cannot be deleted right now, or null. The API enforces the same rule. */
export function deleteGuard(upload: {
	inUse: boolean;
	usedBy: readonly { serviceName: string }[];
}): string | null {
	if (!upload.inUse) return null;
	if (upload.usedBy.length === 0) return "A deployment is building from this archive right now.";
	const names = upload.usedBy.map((u) => u.serviceName).join(", ");
	return `This archive is the source of ${names}. Upload another source for it first.`;
}
