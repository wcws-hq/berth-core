import { z } from "zod";
import { absPath, SECRET_NAME_RE } from "./patterns";

export const MAX_CONFIG_MOUNTS = 16;
export const MAX_CONFIG_FILES_PER_MOUNT = 64;
/** Total content of all config files of one service. */
export const CONFIG_MOUNTS_MAX_BYTES = 256 * 1024;

/** Flat file names only: valid as a ConfigMap key and as a file name, never a path. */
export const CONFIG_FILE_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

const fileName = z
	.string()
	.regex(CONFIG_FILE_NAME_RE, "letters, digits, dot, dash and underscore (max 128)")
	.refine((n) => n !== "." && n !== "..", "must not be . or ..");
const content = z
	.string()
	.max(CONFIG_MOUNTS_MAX_BYTES)
	.refine((c) => !c.includes("\0"), "must be text");

/**
 * A file in a service spec. A plain file keeps its content in the spec. A secret file only references an
 * environment secret, so its content is never stored in the spec or its revisions; it is resolved when deploying.
 */
export const ConfigFileSchema = z.union([
	z.object({ name: fileName, content, secret: z.literal(false).optional() }),
	z.object({
		name: fileName,
		secret: z.literal(true),
		secretName: z.string().regex(SECRET_NAME_RE),
	}),
]);
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

const mountFiles = <T extends z.ZodType<{ name: string }>>(file: T) =>
	z
		.array(file)
		.min(1)
		.max(MAX_CONFIG_FILES_PER_MOUNT)
		.refine(
			(files) => new Set(files.map((f) => f.name)).size === files.length,
			"file names must be unique",
		);

export const ConfigMountSchema = z.object({
	mountPath: absPath,
	files: mountFiles(ConfigFileSchema),
});
export type ConfigMount = z.infer<typeof ConfigMountSchema>;

/** What an agent receives: every file carries its content, `secret` marks the ones to keep out of plain ConfigMaps. */
export const ResolvedConfigMountSchema = z.object({
	mountPath: absPath,
	files: mountFiles(z.object({ name: fileName, content, secret: z.boolean() })),
});
export type ResolvedConfigMount = z.infer<typeof ResolvedConfigMountSchema>;
