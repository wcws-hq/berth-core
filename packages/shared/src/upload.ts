import { z } from "zod";

const MIB = 1024 * 1024;

/** Largest archive the control plane accepts, and the largest an agent downloads. */
export const UPLOAD_MAX_BYTES = 200 * MIB;
/** Safety limits for reading an uploaded archive. The API validates against them and the agent extracts under them. */
export const ARCHIVE_LIMITS = {
	maxEntries: 20_000,
	/** Total uncompressed size of all files. */
	maxExpandedBytes: 1024 * MIB,
	maxFileBytes: 512 * MIB,
	/** Longest path in bytes, and deepest directory nesting. */
	maxPathBytes: 512,
	maxDepth: 32,
	/** Uncompressed over compressed bytes; above this the archive is a decompression bomb. */
	maxRatio: 200,
	/** The ratio only applies once this much has been written, so tiny archives are not refused for compressing well. */
	ratioFloorBytes: 32 * MIB,
} as const;
export type ArchiveLimits = { -readonly [K in keyof typeof ARCHIVE_LIMITS]: number };

export const UPLOAD_FORMATS = ["zip", "tar.gz"] as const;
export const UploadFormatSchema = z.enum(UPLOAD_FORMATS);
export type UploadFormat = z.infer<typeof UploadFormatSchema>;

/** How long an upload that no service references survives before the cleanup job removes it. */
export const UPLOAD_TTL_HOURS = 24;
/** How long a node may use a download grant, and how many times it may fetch (retries after a dropped connection). */
export const UPLOAD_GRANT_TTL_SEC = 10 * 60;
export const UPLOAD_GRANT_MAX_DOWNLOADS = 3;

/** What `build.run` carries so a node can fetch an uploaded source. The grant is bound to one node and one build. */
export const UploadRefSchema = z.object({
	grantId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	sizeBytes: z.number().int().min(1).max(UPLOAD_MAX_BYTES),
	format: UploadFormatSchema,
});
export type UploadRef = z.infer<typeof UploadRefSchema>;

export const UploadSummarySchema = z.object({
	uploadId: z.string(),
	sha256: z.string(),
	size: z.number().int(),
	entries: z.number().int(),
	format: UploadFormatSchema,
	/** Files at the top of the archive, for the preview (at most 50). */
	preview: z
		.array(z.object({ path: z.string(), size: z.number().int(), dir: z.boolean() }))
		.max(50),
	/** Where a Dockerfile, a package.json and so on were found, to pre-select the build type. */
	detected: z.object({
		dockerfile: z.boolean(),
		packageJson: z.boolean(),
		indexHtml: z.boolean(),
		/** The single top-level directory when everything lives in one, so the form can propose it as the root. */
		rootDir: z.string().nullable(),
	}),
});
export type UploadSummary = z.infer<typeof UploadSummarySchema>;
