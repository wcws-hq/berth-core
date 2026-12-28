export type RunStatus = "running" | "succeeded" | "failed";

export const RUN_TONE: Record<RunStatus, "accent" | "success" | "danger"> = {
	running: "accent",
	succeeded: "success",
	failed: "danger",
};

export const RUN_LABEL: Record<RunStatus, string> = {
	running: "Running",
	succeeded: "Succeeded",
	failed: "Failed",
};

/** "820 ms", "42 s", "3 min 07 s", "1 h 12 min". Null while a run has not finished. */
export function runDuration(startedAt: string, finishedAt: string | null): string | null {
	if (finishedAt === null) return null;
	const ms = Date.parse(finishedAt) - Date.parse(startedAt);
	if (!Number.isFinite(ms) || ms < 0) return null;
	if (ms < 1000) return `${ms} ms`;
	const total = Math.round(ms / 1000);
	if (total < 60) return `${total} s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes} min ${String(total % 60).padStart(2, "0")} s`;
	return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

/* ------------------------------------------------------------ destinations */

export type DestinationKind = "local" | "s3";

export interface DestinationFormValues {
	kind: DestinationKind;
	name: string;
	path: string;
	endpoint: string;
	region: string;
	bucket: string;
	prefix: string;
	forcePathStyle: boolean;
	accessKeyId: string;
	secretAccessKey: string;
}

export const EMPTY_DESTINATION: DestinationFormValues = {
	kind: "local",
	name: "",
	path: "",
	endpoint: "",
	region: "us-east-1",
	bucket: "",
	prefix: "",
	forcePathStyle: false,
	accessKeyId: "",
	secretAccessKey: "",
};

export type DestinationFormErrors = Partial<Record<keyof DestinationFormValues, string>>;

const SEGMENTS = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[A-Za-z0-9-]{1,32}$/;
const PREFIX = /^([A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*)?$/;

const dotSegments = (p: string): boolean => p.split("/").some((s) => s === "." || s === "..");

/** Mirrors the API's destination schema. `mode` edit leaves credentials optional (blank keeps them). */
export function validateDestinationForm(
	values: DestinationFormValues,
	mode: "create" | "edit",
): DestinationFormErrors {
	const errors: DestinationFormErrors = {};
	const name = values.name.trim();
	if (name === "") errors.name = "Give the destination a name.";
	else if (name.length > 80) errors.name = "At most 80 characters.";

	if (values.kind === "local") {
		const path = values.path.trim();
		if (path === "") errors.path = "Enter a folder name.";
		else if (!SEGMENTS.test(path) || dotSegments(path)) {
			errors.path =
				"Use plain folder names such as nightly/postgres, without leading slashes or ..";
		}
		return errors;
	}

	const endpoint = values.endpoint.trim();
	if (endpoint !== "") {
		try {
			const url = new URL(endpoint);
			if (url.protocol !== "https:" && url.protocol !== "http:") {
				errors.endpoint = "The endpoint must be an http or https address.";
			} else if (
				url.pathname !== "/" ||
				url.search !== "" ||
				url.hash !== "" ||
				url.username !== ""
			) {
				errors.endpoint = "Use the origin only, for example https://minio.internal:9000.";
			}
		} catch {
			errors.endpoint = "Enter a full address, for example https://minio.internal:9000.";
		}
	}
	if (!REGION.test(values.region.trim())) errors.region = "A region such as us-east-1.";
	if (!BUCKET.test(values.bucket.trim()))
		errors.bucket = "3 to 63 lowercase letters, digits, dots and dashes.";
	const prefix = values.prefix.trim();
	if (!PREFIX.test(prefix) || dotSegments(prefix)) {
		errors.prefix = "A folder path without leading or trailing slash.";
	}
	if (mode === "create") {
		if (values.accessKeyId === "") errors.accessKeyId = "Enter the access key id.";
		if (values.secretAccessKey === "") errors.secretAccessKey = "Enter the secret access key.";
	}
	return errors;
}

export type DestinationCreateBody =
	| { kind: "local"; name: string; path: string }
	| {
			kind: "s3";
			name: string;
			endpoint?: string;
			region: string;
			bucket: string;
			prefix: string;
			forcePathStyle: boolean;
			accessKeyId: string;
			secretAccessKey: string;
	  };

export function toCreateBody(values: DestinationFormValues): DestinationCreateBody {
	const name = values.name.trim();
	if (values.kind === "local") return { kind: "local", name, path: values.path.trim() };
	const endpoint = values.endpoint.trim();
	return {
		kind: "s3",
		name,
		...(endpoint !== "" ? { endpoint } : {}),
		region: values.region.trim(),
		bucket: values.bucket.trim(),
		prefix: values.prefix.trim(),
		forcePathStyle: values.forcePathStyle,
		accessKeyId: values.accessKeyId,
		secretAccessKey: values.secretAccessKey,
	};
}

export interface ExistingDestination {
	name: string;
	kind: DestinationKind;
	config: Readonly<Record<string, string>>;
}

export function destinationToForm(d: ExistingDestination): DestinationFormValues {
	return {
		...EMPTY_DESTINATION,
		kind: d.kind,
		name: d.name,
		path: d.config.path ?? "",
		endpoint: d.config.endpoint ?? "",
		region: d.config.region ?? EMPTY_DESTINATION.region,
		bucket: d.config.bucket ?? "",
		prefix: d.config.prefix ?? "",
		forcePathStyle: d.config.forcePathStyle === "true",
	};
}

export interface DestinationPatch {
	name?: string;
	path?: string;
	endpoint?: string | null;
	region?: string;
	bucket?: string;
	prefix?: string;
	forcePathStyle?: boolean;
	accessKeyId?: string;
	secretAccessKey?: string;
}

/** Only what changed; credentials are sent only when typed, and an emptied endpoint becomes null. */
export function toUpdatePatch(
	existing: ExistingDestination,
	values: DestinationFormValues,
): DestinationPatch {
	const before = destinationToForm(existing);
	const patch: DestinationPatch = {};
	if (values.name.trim() !== before.name) patch.name = values.name.trim();
	if (existing.kind === "local") {
		if (values.path.trim() !== before.path) patch.path = values.path.trim();
		return patch;
	}
	const endpoint = values.endpoint.trim();
	if (endpoint !== before.endpoint) patch.endpoint = endpoint === "" ? null : endpoint;
	if (values.region.trim() !== before.region) patch.region = values.region.trim();
	if (values.bucket.trim() !== before.bucket) patch.bucket = values.bucket.trim();
	if (values.prefix.trim() !== before.prefix) patch.prefix = values.prefix.trim();
	if (values.forcePathStyle !== before.forcePathStyle) patch.forcePathStyle = values.forcePathStyle;
	if (values.accessKeyId !== "") patch.accessKeyId = values.accessKeyId;
	if (values.secretAccessKey !== "") patch.secretAccessKey = values.secretAccessKey;
	return patch;
}

/** One-line description of where a destination writes, for tables and pickers. */
export function destinationSummary(d: ExistingDestination): string {
	if (d.kind === "local") return `node:backups/${d.config.path ?? ""}`;
	const where = d.config.endpoint ? new URL(d.config.endpoint).host : "AWS";
	const prefix = d.config.prefix ? `/${d.config.prefix}` : "";
	return `s3://${d.config.bucket ?? ""}${prefix} on ${where}`;
}

/* ----------------------------------------------------------------- restore */

/** A restore replaces live data; it is allowed only once the exact database name is typed. */
export const restoreConfirmed = (typed: string, databaseName: string): boolean =>
	typed === databaseName && databaseName !== "";

/** Progress of the latest restore, from a `backup.events` message or reconstructed from a run row. */
export interface BackupEventView {
	kind: "backup" | "restore";
	runId: string;
	serviceId: string;
	/** The volume a volume backup or restore is about; absent for databases. */
	volume?: string | null;
	status: "running" | "succeeded" | "failed";
	error: string | null;
	at: string;
}

export interface RunRestoreRow {
	id: string;
	serviceId: string;
	volumeName?: string | null;
	restoreStatus: "running" | "succeeded" | "failed" | null;
	restoreError: string | null;
	restoreStartedAt: string | null;
	restoreFinishedAt: string | null;
}

/**
 * The restore to show. The run rows are the record (they survive a reload and a dropped event
 * stream); the live event wins only when it is at least as new. Without an event, only a restore that
 * is still running is worth a banner.
 */
export function currentRestore(
	event: BackupEventView | null,
	rows: readonly RunRestoreRow[],
): BackupEventView | null {
	let candidate: BackupEventView | null = null;
	for (const r of rows) {
		if (r.restoreStatus === null) continue;
		const at = r.restoreFinishedAt ?? r.restoreStartedAt;
		if (at === null) continue;
		if (candidate !== null && Date.parse(at) <= Date.parse(candidate.at)) continue;
		candidate = {
			kind: "restore",
			runId: r.id,
			serviceId: r.serviceId,
			volume: r.volumeName ?? null,
			status: r.restoreStatus,
			error: r.restoreError,
			at,
		};
	}
	if (candidate === null) return event;
	if (event === null) return candidate.status === "running" ? candidate : null;
	return Date.parse(candidate.at) > Date.parse(event.at) ? candidate : event;
}
