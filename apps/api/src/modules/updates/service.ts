import { createHash } from "node:crypto";
import { ReleaseVerificationError, readPinnedKeyTexts, verifyReleaseManifest } from "@wcws/crypto";
import { type Database, instanceSetting, organization } from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import {
	AppError,
	assessRelease,
	RELEASE_MANIFEST_MAX_BYTES,
	RELEASE_SIGNATURE_MAX_BYTES,
	type ReleaseAssessment,
	type ReleaseChannel,
	ReleaseChannelSchema,
	type ReleaseManifest,
	VERSION,
} from "@wcws/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Config } from "../../config";
import { publishPlatformEvent } from "../../events";
import { type OutboundFetch, outboundFetch, type SafeResponse } from "../../safe-fetch";
import {
	readUpdaterInfo,
	readUpdateStatus,
	requestPending,
	TERMINAL_STATES,
	type UpdateState,
	type UpdateStatus,
	writeUpdateRequest,
	writeUrlHint,
} from "./files";
import { parseManifestUrlTemplate, resolveManifestUrl, signatureUrl } from "./url";

const log = getLogger("updates");

export type UpdateDeps = { db: Database; config: Config };

const KEYS = {
	settings: "updates.settings",
	cache: "updates.release",
	lastCheck: "updates.last_check",
	announced: "updates.announced",
	pending: "updates.pending",
	history: "updates.history",
} as const;

const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 4;
const HISTORY_KEEP = 30;
/** A request the host updater has not started on after this long means its units are missing or stopped. */
const QUEUED_STALE_MS = 3 * 60_000;
/** A status that stopped changing this long ago is not "in progress" any more (the updater died). */
const ACTIVE_STALE_MS = 45 * 60_000;

/* ------------------------------------------------------------------ stored state */

const SettingsSchema = z.object({
	manifestUrl: z.string().nullable(),
	channel: ReleaseChannelSchema.nullable(),
	autoCheck: z.boolean(),
	/** Absent in settings saved before 0.9.5: on. */
	autoAgents: z.boolean().optional(),
});
const CacheSchema = z.object({
	checkedAt: z.iso.datetime(),
	manifestUrl: z.string(),
	/** The exact bytes that verified, as text (a signed manifest is UTF-8 JSON). Verified again on every read. */
	manifest: z.string(),
	signature: z.string(),
});
const LastCheckSchema = z.object({
	at: z.iso.datetime(),
	ok: z.boolean(),
	error: z.string().nullable(),
});
const AnnouncedSchema = z.object({ version: z.string() });
const PendingSchema = z.object({
	id: z.string(),
	from: z.string(),
	to: z.string(),
	requestedAt: z.iso.datetime(),
	actor: z.string().nullable(),
});
type PendingUpdate = z.infer<typeof PendingSchema>;
const HistorySchema = z
	.array(
		z.object({
			id: z.string(),
			at: z.string(),
			from: z.string(),
			to: z.string(),
			outcome: z.enum(["requested", "succeeded", "rolled_back", "failed"]),
			message: z.string(),
			actor: z.string().nullable(),
		}),
	)
	.max(HISTORY_KEEP);
type HistoryEntry = z.infer<typeof HistorySchema>[number];

async function readSetting<T>(db: Database, key: string, schema: z.ZodType<T>): Promise<T | null> {
	const row = (
		await db
			.select({ value: instanceSetting.value })
			.from(instanceSetting)
			.where(and(isNull(instanceSetting.organizationId), eq(instanceSetting.key, key)))
			.limit(1)
	)[0];
	if (!row) return null;
	const parsed = schema.safeParse(row.value);
	return parsed.success ? parsed.data : null;
}

async function writeSetting(db: Database, key: string, value: unknown): Promise<void> {
	await db
		.insert(instanceSetting)
		.values({ organizationId: null, key, value })
		.onConflictDoUpdate({
			target: [instanceSetting.key],
			targetWhere: sql`organization_id is null`,
			set: { value, updatedAt: new Date() },
		});
}

/* ---------------------------------------------------------------------- settings */

export type EffectiveSettings = {
	/** The URL template that is used, or null when none is configured anywhere. */
	manifestUrl: string | null;
	/** Where it comes from: the server's environment wins (the host updater reads the same value from `.env`). */
	urlSource: "environment" | "settings" | "none";
	channel: ReleaseChannel;
	channelSource: "environment" | "settings" | "default";
	autoCheck: boolean;
	/** Servers move to the agent of the release the control plane runs without anyone pressing "Update agent". */
	autoAgents: boolean;
};

export async function loadSettings(deps: UpdateDeps): Promise<EffectiveSettings> {
	const stored = await readSetting(deps.db, KEYS.settings, SettingsSchema);
	const env = deps.config.updates;
	const manifestUrl = env.manifestUrl ?? stored?.manifestUrl ?? null;
	return {
		manifestUrl,
		urlSource: env.manifestUrl ? "environment" : stored?.manifestUrl ? "settings" : "none",
		channel: env.channel ?? stored?.channel ?? "stable",
		channelSource: env.channel ? "environment" : stored?.channel ? "settings" : "default",
		autoCheck: stored?.autoCheck ?? true,
		autoAgents: stored?.autoAgents ?? true,
	};
}

export type SettingsInput = {
	manifestUrl?: string | null;
	channel?: ReleaseChannel;
	autoCheck?: boolean;
	autoAgents?: boolean;
};

/** Save what the owner changed. A value the server's environment fixes cannot be overridden here. */
export async function saveSettings(
	deps: UpdateDeps,
	input: SettingsInput,
): Promise<EffectiveSettings> {
	const current = await loadSettings(deps);
	const stored = (await readSetting(deps.db, KEYS.settings, SettingsSchema)) ?? {
		manifestUrl: null,
		channel: null,
		autoCheck: true,
	};
	const next = { ...stored };
	if (input.manifestUrl !== undefined) {
		if (current.urlSource === "environment") {
			throw new AppError(
				"CONFLICT",
				"The manifest URL is fixed by WCWS_UPDATE_MANIFEST_URL on the server. Change it there.",
			);
		}
		next.manifestUrl =
			input.manifestUrl === null ? null : parseManifestUrlTemplate(input.manifestUrl);
	}
	if (input.channel !== undefined) {
		if (current.channelSource === "environment") {
			throw new AppError(
				"CONFLICT",
				"The channel is fixed by WCWS_UPDATE_CHANNEL on the server. Change it there.",
			);
		}
		next.channel = input.channel;
	}
	if (input.autoCheck !== undefined) next.autoCheck = input.autoCheck;
	if (input.autoAgents !== undefined) next.autoAgents = input.autoAgents;
	await writeSetting(deps.db, KEYS.settings, next);
	return loadSettings(deps);
}

/* ------------------------------------------------------------------------ fetch */

function header(res: SafeResponse, name: string): string | undefined {
	const value = res.headers[name];
	return Array.isArray(value) ? value[0] : value;
}

/**
 * GET through the safe fetch, following a few redirects (release hosts such as GitHub redirect to their CDN). Every
 * hop goes through the same guard again and must stay on https, so a redirect cannot lead anywhere the guard forbids.
 */
export async function fetchRelease(
	url: URL,
	opts: { maxBytes: number; saveTo?: string; timeoutMs?: number; fetcher?: OutboundFetch },
): Promise<SafeResponse> {
	const fetcher = opts.fetcher ?? outboundFetch;
	let current = url;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const res = await fetcher({
			url: current,
			maxBytes: opts.maxBytes,
			timeoutMs: opts.timeoutMs ?? FETCH_TIMEOUT_MS,
			headers: {
				accept: opts.saveTo ? "application/octet-stream" : "application/json, text/plain",
			},
			...(opts.saveTo ? { saveTo: opts.saveTo } : {}),
		});
		if (![301, 302, 303, 307, 308].includes(res.status)) return res;
		const location = header(res, "location");
		if (!location)
			throw new AppError("BAD_REQUEST", "The release server sent a redirect without a target.");
		current = new URL(location, current);
		if (current.protocol !== "https:") {
			throw new AppError("BAD_REQUEST", "The release server redirected away from https.");
		}
	}
	throw new AppError("BAD_REQUEST", "The release server redirected too many times.");
}

/* ----------------------------------------------------------------------- verify */

export type VerifiedRelease = {
	manifest: ReleaseManifest;
	/** SHA-256 of the exact manifest bytes: what an update request carries. */
	sha256: string;
	raw: string;
	signature: string;
	manifestUrl: string;
	checkedAt: string;
};

function pinnedKeyTexts(config: Config): Promise<string[]> {
	return readPinnedKeyTexts(config.updates.keyFile, config.updates.keysDir ?? undefined);
}

function verifyText(
	keys: readonly string[],
	raw: string,
	signature: string,
	channel: ReleaseChannel,
	now: Date,
): ReleaseManifest {
	return verifyReleaseManifest({
		manifest: Buffer.from(raw, "utf8"),
		signature,
		keys,
		now,
		channel,
	});
}

/** The cached release, verified again against the pinned keys right now (a tampered cache row verifies as nothing). */
export async function loadVerifiedRelease(
	deps: UpdateDeps,
	now: Date = new Date(),
): Promise<VerifiedRelease | null> {
	const cache = await readSetting(deps.db, KEYS.cache, CacheSchema);
	if (!cache) return null;
	const settings = await loadSettings(deps);
	try {
		const manifest = verifyText(
			await pinnedKeyTexts(deps.config),
			cache.manifest,
			cache.signature,
			settings.channel,
			now,
		);
		return {
			manifest,
			sha256: createHash("sha256").update(cache.manifest, "utf8").digest("hex"),
			raw: cache.manifest,
			signature: cache.signature,
			manifestUrl: cache.manifestUrl,
			checkedAt: cache.checkedAt,
		};
	} catch (e) {
		if (e instanceof ReleaseVerificationError) return null;
		throw e;
	}
}

/* ------------------------------------------------------------------------ check */

let inFlight: Promise<VerifiedRelease> | null = null;

const failureText = (e: unknown): string =>
	scrubString(e instanceof Error ? e.message : "The update check failed.").slice(0, 500);

async function runCheck(deps: UpdateDeps, now: Date): Promise<VerifiedRelease> {
	const settings = await loadSettings(deps);
	if (!settings.manifestUrl) {
		throw new AppError(
			"BAD_REQUEST",
			"No release manifest URL is configured. Enter one in Settings > Updates.",
		);
	}
	const manifestUrl = resolveManifestUrl(settings.manifestUrl, settings.channel);
	const manifestRes = await fetchRelease(manifestUrl, { maxBytes: RELEASE_MANIFEST_MAX_BYTES });
	if (manifestRes.status !== 200) {
		throw new AppError(
			"BAD_REQUEST",
			`The release server answered HTTP ${manifestRes.status} for the manifest.`,
		);
	}
	const sigRes = await fetchRelease(signatureUrl(manifestUrl), {
		maxBytes: RELEASE_SIGNATURE_MAX_BYTES,
	});
	if (sigRes.status !== 200) {
		throw new AppError(
			"BAD_REQUEST",
			`The release server answered HTTP ${sigRes.status} for the signature file (release.json.sig). Unsigned releases are never installed.`,
		);
	}
	let manifest: ReleaseManifest;
	try {
		manifest = verifyText(
			await pinnedKeyTexts(deps.config),
			manifestRes.body,
			sigRes.body,
			settings.channel,
			now,
		);
	} catch (e) {
		if (e instanceof ReleaseVerificationError) {
			log.warn({ reason: e.reason, url: manifestUrl.origin }, "release manifest refused");
			throw new AppError("POLICY_VIOLATION", `The release was refused: ${e.message}`);
		}
		throw e;
	}
	const checkedAt = now.toISOString();
	await writeSetting(deps.db, KEYS.cache, {
		checkedAt,
		manifestUrl: settings.manifestUrl,
		manifest: manifestRes.body,
		signature: sigRes.body,
	});
	return {
		manifest,
		sha256: createHash("sha256").update(manifestRes.body, "utf8").digest("hex"),
		raw: manifestRes.body,
		signature: sigRes.body,
		manifestUrl: settings.manifestUrl,
		checkedAt,
	};
}

/** Tell the operator organization, once per version, that a newer release exists. Other organizations cannot act on it. */
async function announce(deps: UpdateDeps, release: VerifiedRelease, now: Date): Promise<void> {
	const assessment = assessRelease(release.manifest, VERSION);
	if (assessment.state !== "available" && assessment.state !== "required") return;
	const announced = await readSetting(deps.db, KEYS.announced, AnnouncedSchema);
	if (announced?.version === release.manifest.version) return;
	await writeSetting(deps.db, KEYS.announced, { version: release.manifest.version });
	const orgs = await deps.db
		.select({ id: organization.id })
		.from(organization)
		.where(eq(organization.isOperator, true));
	for (const org of orgs) {
		publishPlatformEvent({
			kind: "update.available",
			organizationId: org.id,
			at: now.toISOString(),
			version: release.manifest.version,
			currentVersion: VERSION,
			channel: release.manifest.channel,
			critical: release.manifest.critical,
		});
	}
}

/**
 * Fetch and verify the manifest and its signature, cache the result, and announce a newer release. Concurrent
 * callers share one request. A failure is remembered (the page shows it) and thrown.
 */
export function checkForUpdate(
	deps: UpdateDeps,
	now: () => Date = () => new Date(),
): Promise<VerifiedRelease> {
	inFlight ??= (async () => {
		const at = now();
		try {
			const release = await runCheck(deps, at);
			await writeSetting(deps.db, KEYS.lastCheck, { at: at.toISOString(), ok: true, error: null });
			await announce(deps, release, at);
			return release;
		} catch (e) {
			await writeSetting(deps.db, KEYS.lastCheck, {
				at: at.toISOString(),
				ok: false,
				error: failureText(e),
			}).catch((err: unknown) => log.error({ err }, "could not record the failed update check"));
			throw e;
		}
	})().finally(() => {
		inFlight = null;
	});
	return inFlight;
}

export async function lastCheckedAt(deps: UpdateDeps): Promise<Date | null> {
	const last = await readSetting(deps.db, KEYS.lastCheck, LastCheckSchema);
	return last ? new Date(last.at) : null;
}

/* ------------------------------------------------------------- apply and progress */

async function readHistory(deps: UpdateDeps): Promise<HistoryEntry[]> {
	return (await readSetting(deps.db, KEYS.history, HistorySchema)) ?? [];
}

async function appendHistory(deps: UpdateDeps, entry: HistoryEntry): Promise<void> {
	const history = await readHistory(deps);
	const next = [
		entry,
		...history.filter((h) => !(h.id === entry.id && h.outcome === entry.outcome)),
	];
	await writeSetting(deps.db, KEYS.history, next.slice(0, HISTORY_KEEP));
}

export type ApplyActor = { userId: string; label: string };

/**
 * Ask the host updater to install the cached, verified release. The request holds only the version and the manifest
 * digest; the host downloads and verifies everything itself and refuses anything not genuinely signed and newer.
 */
export async function requestControlUpdate(
	deps: UpdateDeps,
	actor: ApplyActor,
	now: () => Date = () => new Date(),
): Promise<{ id: string; version: string }> {
	const dir = deps.config.updates.dir;
	if (!(await readUpdaterInfo(dir))) {
		throw new AppError(
			"CONFLICT",
			"The host updater is not installed on this server. Run install.sh again as root (docs/DEPLOY.md, Updates), or update with upgrade.sh.",
		);
	}
	const release = await loadVerifiedRelease(deps, now());
	if (!release) {
		throw new AppError(
			"CONFLICT",
			"There is no verified release to install. Check for updates first.",
		);
	}
	const assessment = assessRelease(release.manifest, VERSION);
	if (assessment.state !== "available" && assessment.state !== "required") {
		throw new AppError(
			"CONFLICT",
			assessment.reason ?? "This installation is already up to date with the published release.",
		);
	}
	const progress = await currentProgress(deps, now());
	if (progress?.active) {
		throw new AppError("CONFLICT", "An update is already in progress.");
	}
	if (await requestPending(dir)) {
		throw new AppError("CONFLICT", "An update request is already waiting for the host updater.");
	}
	const settings = await loadSettings(deps);
	await writeUrlHint(dir, release.manifestUrl, settings.channel);
	const request = await writeUpdateRequest(dir, {
		version: release.manifest.version,
		manifestSha256: release.sha256,
		now: now(),
	});
	await writeSetting(deps.db, KEYS.pending, {
		id: request.id,
		from: VERSION,
		to: request.version,
		requestedAt: request.requestedAt,
		actor: actor.label,
	} satisfies PendingUpdate);
	await appendHistory(deps, {
		id: request.id,
		at: request.requestedAt,
		from: VERSION,
		to: request.version,
		outcome: "requested",
		message: "Update requested",
		actor: actor.label,
	});
	return { id: request.id, version: request.version };
}

type Progress = {
	id: string;
	/** `queued` until the host updater picks the request up; then the updater's own state. */
	state: UpdateState | "queued";
	message: string;
	from: string;
	to: string;
	startedAt: string | null;
	updatedAt: string | null;
	rollbackVersion: string | null;
	/** The update is still running (not finished, not stalled). */
	active: boolean;
	/** The request has waited longer than the host updater should need to start. */
	stalled: boolean;
};

const OUTCOME = { healthy: "succeeded", rolled_back: "rolled_back", failed: "failed" } as const;

async function recordFinished(deps: UpdateDeps, status: UpdateStatus): Promise<void> {
	if (status.state !== "healthy" && status.state !== "rolled_back" && status.state !== "failed")
		return;
	const outcome = OUTCOME[status.state];
	const history = await readHistory(deps);
	if (history.some((h) => h.id === status.id && h.outcome === outcome)) return;
	const pending = await readSetting(deps.db, KEYS.pending, PendingSchema);
	await appendHistory(deps, {
		id: status.id,
		at: status.updatedAt,
		from: status.from,
		to: status.to,
		outcome,
		message: status.message,
		actor: pending?.id === status.id ? pending.actor : null,
	});
}

/**
 * The update in progress or the last one: the host updater's status file, or "queued" for a request it has not
 * started yet. A finished update is recorded in the history the first time it is seen, also one started on the host.
 */
async function currentProgress(deps: UpdateDeps, now: Date): Promise<Progress | null> {
	const dir = deps.config.updates.dir;
	const status = await readUpdateStatus(dir);
	const pending = await readSetting(deps.db, KEYS.pending, PendingSchema);
	if (status) await recordFinished(deps, status);
	if (pending && pending.id !== status?.id) {
		const age = now.getTime() - Date.parse(pending.requestedAt);
		const waiting = await requestPending(dir);
		// A request whose file is gone but whose status never appeared was consumed and lost.
		if (waiting || age < QUEUED_STALE_MS) {
			return {
				id: pending.id,
				state: "queued",
				message: "Waiting for the host updater to start",
				from: pending.from,
				to: pending.to,
				startedAt: null,
				updatedAt: pending.requestedAt,
				rollbackVersion: null,
				active: age < ACTIVE_STALE_MS,
				stalled: age >= QUEUED_STALE_MS,
			};
		}
	}
	if (!status) return null;
	const terminal = TERMINAL_STATES.includes(status.state);
	const age = now.getTime() - Date.parse(status.updatedAt);
	return {
		id: status.id,
		state: status.state,
		message: status.message,
		from: status.from,
		to: status.to,
		startedAt: status.startedAt || null,
		updatedAt: status.updatedAt || null,
		rollbackVersion: status.rollbackVersion,
		active: !terminal && !(age > ACTIVE_STALE_MS),
		stalled: false,
	};
}

/** The control plane itself is being updated, or the host has not said yet how that ended. */
export async function controlUpdateActive(deps: UpdateDeps, now: Date): Promise<boolean> {
	return (await currentProgress(deps, now))?.active ?? false;
}

/* ---------------------------------------------------------------------- overview */

type ReleaseView = {
	version: string;
	channel: ReleaseChannel;
	publishedAt: string;
	expiresAt: string | null;
	minimumFromVersion: string;
	critical: boolean;
	notes: string;
	migrationNotes: string;
	artifacts: ReleaseManifest["artifacts"];
	assessment: ReleaseAssessment;
	manifestSha256: string;
};

export type UpdateOverview = {
	currentVersion: string;
	settings: EffectiveSettings;
	/** Number of pinned release keys; 0 means every update is refused. */
	pinnedKeys: number;
	check: { checkedAt: string | null; ok: boolean | null; error: string | null };
	release: ReleaseView | null;
	hostUpdater: { ready: boolean; unattended: boolean; version: string | null };
	progress: Progress | null;
	/** The previous version the host kept images and configuration for, or null. */
	rollbackVersion: string | null;
	history: HistoryEntry[];
};

function countKeys(texts: readonly string[]): number {
	return texts.reduce((n, t) => n + (t.match(/-----BEGIN PUBLIC KEY-----/g)?.length ?? 0), 0);
}

export async function buildOverview(
	deps: UpdateDeps,
	now: Date = new Date(),
): Promise<UpdateOverview> {
	// First: reading the progress records a finished update in the history the overview then returns.
	const progress = await currentProgress(deps, now);
	const [settings, release, last, info, keys, history] = await Promise.all([
		loadSettings(deps),
		loadVerifiedRelease(deps, now),
		readSetting(deps.db, KEYS.lastCheck, LastCheckSchema),
		readUpdaterInfo(deps.config.updates.dir),
		pinnedKeyTexts(deps.config),
		readHistory(deps),
	]);
	const status = await readUpdateStatus(deps.config.updates.dir);
	return {
		currentVersion: VERSION,
		settings,
		pinnedKeys: countKeys(keys),
		check: {
			checkedAt: release?.checkedAt ?? last?.at ?? null,
			ok: last?.ok ?? null,
			error: last?.error ?? null,
		},
		release: release && {
			version: release.manifest.version,
			channel: release.manifest.channel,
			publishedAt: release.manifest.publishedAt,
			expiresAt: release.manifest.expiresAt ?? null,
			minimumFromVersion: release.manifest.minimumFromVersion,
			critical: release.manifest.critical,
			notes: release.manifest.notes,
			migrationNotes: release.manifest.migrationNotes,
			artifacts: release.manifest.artifacts,
			assessment: assessRelease(release.manifest, VERSION),
			manifestSha256: release.sha256,
		},
		hostUpdater: {
			ready: info !== null,
			unattended: info?.unattended ?? false,
			version: info?.updaterVersion || null,
		},
		progress,
		rollbackVersion: status?.rollbackVersion ?? null,
		history: history.slice(0, 15),
	};
}

/** Cheap summary for the sidebar badge: is a newer release known (from the verified cache)? */
export async function availableUpdate(
	deps: UpdateDeps,
	now: Date = new Date(),
): Promise<{ version: string; critical: boolean } | null> {
	const release = await loadVerifiedRelease(deps, now);
	if (!release) return null;
	const assessment = assessRelease(release.manifest, VERSION);
	if (assessment.state !== "available" && assessment.state !== "required") return null;
	return { version: release.manifest.version, critical: release.manifest.critical };
}
