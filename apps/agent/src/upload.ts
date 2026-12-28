import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractArchive } from "@wcws/archive";
import { AppError, UPLOAD_MAX_BYTES, type UploadRef } from "@wcws/shared";
import { uploadUrl } from "./connection";
import { downloadToFile } from "./download";

/** Gets an uploaded source onto this node and extracts it into `dest`, which the caller owns and later removes. */
export type UploadFetcher = (upload: UploadRef, dest: string, signal: AbortSignal) => Promise<void>;

export type UploadFetcherOptions = {
	gatewayUrl: string;
	/** Read per download, so a renewed certificate is picked up. */
	tls: () => { ca: string; cert: string; key: string };
	/** Overrides the scratch location (tests). */
	scratchDir?: string;
};

/**
 * The agent's side of an upload build: download the archive over mTLS into a scratch directory, check its size
 * and SHA-256 against what the control plane signed into the command, extract it under the same safety limits the
 * control plane validated it with, and delete the archive again. The extracted tree is the caller's to build from.
 */
export function createUploadFetcher(options: UploadFetcherOptions): UploadFetcher {
	return async (upload, dest, signal) => {
		const scratch = await mkdtemp(
			join(options.scratchDir ?? (await realpath(tmpdir())), "wcws-upload-"),
		);
		try {
			const file = join(scratch, "archive.bin");
			const got = await downloadToFile(
				uploadUrl(options.gatewayUrl, upload.grantId),
				options.tls(),
				file,
				{
					maxBytes: Math.min(upload.sizeBytes, UPLOAD_MAX_BYTES),
					signal,
					what: "source",
				},
			);
			if (got.bytes !== upload.sizeBytes || got.sha256 !== upload.sha256) {
				throw new AppError(
					"BAD_REQUEST",
					"The downloaded source does not match its recorded digest and size, so it was discarded.",
				);
			}
			await extractArchive(file, upload.format, dest, { signal });
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	};
}
