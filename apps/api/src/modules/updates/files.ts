import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newId, ReleaseChannelSchema, SemverSchema } from "@wcws/shared";
import { z } from "zod";

/**
 * The only channel between the control plane and the host updater: a few small files in `<data>/updates`, which the
 * installation mounts from `<install dir>/updates`. The control plane writes `request.json` (and a URL hint); the root
 * updater writes `status.json` and `updater.json`. The host never trusts anything in this directory beyond the version
 * and the manifest digest of the request, and re-verifies the release itself (deploy/release/wcws-updater.sh).
 */
export const UPDATE_FILES = {
	request: "request.json",
	status: "status.json",
	updater: "updater.json",
	urlHint: "manifest-url",
} as const;

/** Both directions are tiny; anything larger is not ours and is not parsed. */
const MAX_FILE_BYTES = 16 * 1024;

const UpdateRequestSchema = z.object({
	schema: z.literal(1),
	id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
	version: SemverSchema,
	/** SHA-256 (hex) of the exact `release.json` bytes the control plane verified. */
	manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
	requestedAt: z.iso.datetime(),
});
export type UpdateRequest = z.infer<typeof UpdateRequestSchema>;

const UPDATE_STATES = [
	"checking",
	"downloading",
	"verifying",
	"backing_up",
	"loading",
	"restarting",
	"migrating",
	"healthy",
	"rolled_back",
	"failed",
] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];
export const TERMINAL_STATES: readonly UpdateState[] = ["healthy", "rolled_back", "failed"];

const UpdateStatusSchema = z.object({
	schema: z.literal(1),
	id: z.string().max(64),
	state: z.enum(UPDATE_STATES),
	message: z.string().max(1000),
	from: z.string().max(64),
	to: z.string().max(64),
	startedAt: z.string().max(40),
	updatedAt: z.string().max(40),
	rollbackVersion: z.string().max(64).nullable(),
});
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

const UpdaterInfoSchema = z.object({
	schema: z.literal(1),
	updaterVersion: z.string().max(64),
	unattended: z.boolean(),
	registeredAt: z.string().max(40),
});
export type UpdaterInfo = z.infer<typeof UpdaterInfoSchema>;

async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
		const parsed = schema.safeParse(JSON.parse(await readFile(path, "utf8")));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** Write via a temporary file in the same directory so the host never sees a half-written file. */
async function writeAtomic(dir: string, name: string, text: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o750 });
	const tmp = join(dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
	await writeFile(tmp, text, { mode: 0o640, flag: "wx" });
	await rename(tmp, join(dir, name));
}

/** True while a request waits for the host updater, which removes the file as soon as it has read it. */
export async function requestPending(dir: string): Promise<boolean> {
	return stat(join(dir, UPDATE_FILES.request)).then(
		() => true,
		() => false,
	);
}

export async function writeUpdateRequest(
	dir: string,
	input: { version: string; manifestSha256: string; now: Date },
): Promise<UpdateRequest> {
	const request: UpdateRequest = {
		schema: 1,
		id: newId("upd").replace(/[^A-Za-z0-9_-]/g, "_"),
		version: input.version,
		manifestSha256: input.manifestSha256,
		requestedAt: input.now.toISOString(),
	};
	await writeAtomic(dir, UPDATE_FILES.request, `${JSON.stringify(request)}\n`);
	return request;
}

/**
 * What Settings > Updates saved: line 1 the manifest URL template, line 2 the channel. The host updater uses it only
 * when its own `.env` names no URL, and applies stricter checks than for its own configuration.
 */
export function writeUrlHint(dir: string, url: string, channel: string): Promise<void> {
	return writeAtomic(dir, UPDATE_FILES.urlHint, `${url}\n${ReleaseChannelSchema.parse(channel)}\n`);
}

export function readUpdateStatus(dir: string): Promise<UpdateStatus | null> {
	return readJson(join(dir, UPDATE_FILES.status), UpdateStatusSchema);
}

export function readUpdaterInfo(dir: string): Promise<UpdaterInfo | null> {
	return readJson(join(dir, UPDATE_FILES.updater), UpdaterInfoSchema);
}
