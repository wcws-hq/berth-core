import { type UploadSummary, UploadSummarySchema } from "@wcws/shared";
import { uploadErrorMessage } from "./upload-model";

export class UploadError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "UploadError";
	}
}

export interface ArchiveUpload {
	result: Promise<UploadSummary>;
	abort: () => void;
}

function parseBody(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * Streams one archive to `POST /api/uploads` with the session cookie. XMLHttpRequest is used because it is the
 * only browser API that reports how many request bytes have been sent. The file name travels in a header; the
 * server only uses it for display.
 */
export function uploadArchive(
	file: File,
	onProgress: (loaded: number, total: number) => void,
): ArchiveUpload {
	const xhr = new XMLHttpRequest();
	const { promise, resolve, reject } = Promise.withResolvers<UploadSummary>();
	xhr.open("POST", "/api/uploads");
	xhr.withCredentials = true;
	xhr.responseType = "text";
	xhr.setRequestHeader("content-type", "application/octet-stream");
	xhr.setRequestHeader("x-upload-filename", encodeURIComponent(file.name));
	xhr.upload.onprogress = (e) => {
		if (e.lengthComputable) onProgress(e.loaded, e.total);
	};
	xhr.onerror = () => reject(new UploadError(uploadErrorMessage(0, null), 0));
	xhr.onabort = () => reject(new UploadError("The upload was cancelled.", 0));
	xhr.ontimeout = () => reject(new UploadError(uploadErrorMessage(0, null), 0));
	xhr.onload = () => {
		const body = parseBody(xhr.responseText);
		if (xhr.status >= 200 && xhr.status < 300) {
			const parsed = UploadSummarySchema.safeParse(body);
			if (parsed.success) resolve(parsed.data);
			else reject(new UploadError("The server sent an unreadable answer.", xhr.status));
			return;
		}
		reject(new UploadError(uploadErrorMessage(xhr.status, body), xhr.status));
	};
	xhr.send(file);
	return { result: promise, abort: () => xhr.abort() };
}
