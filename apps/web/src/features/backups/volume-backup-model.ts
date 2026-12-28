import { type ScheduleFormValues, toScheduleInput } from "./cron-model";

export type BackupKind = "database" | "volume";

/** "storefront / uploads" for a volume backup, the service name for a database one. */
export function subjectLabel(row: {
	kind: BackupKind;
	serviceName: string | null;
	volumeName: string | null;
}): string {
	const service = row.serviceName ?? "deleted";
	return row.kind === "volume" && row.volumeName ? `${service} / ${row.volumeName}` : service;
}

/* ------------------------------------------------------------------ restore */

export interface RestoreGuard {
	/** The service name must be typed before the restore can start. */
	requiresName: boolean;
	/** The text to type, or null when nothing has to be typed. */
	requireText: string | null;
	/** Whether the restore may be submitted with what has been typed. */
	canSubmit: boolean;
	/** The `confirm` field of the API call; absent when the service is stopped. */
	confirm: string | undefined;
}

/**
 * What a restore needs before it may start. A database is replaced while it runs, so its name is always typed.
 * A volume restore needs the service to be stopped (nothing writes to the files), or the service name typed.
 * `serviceStopped` is null when the page does not know the state of the service, which counts as running.
 * The API repeats this against the live state of the node.
 */
export function restoreGuard(input: {
	kind: BackupKind;
	serviceName: string;
	serviceStopped: boolean | null;
	typed: string;
}): RestoreGuard {
	const requiresName =
		input.serviceName !== "" && !(input.kind === "volume" && input.serviceStopped === true);
	const typedOk = input.typed === input.serviceName && input.serviceName !== "";
	return {
		requiresName,
		requireText: requiresName ? input.serviceName : null,
		canSubmit: requiresName ? typedOk : input.serviceName !== "",
		confirm: requiresName && typedOk ? input.serviceName : undefined,
	};
}

/** Title and warning of the restore dialog. The overwrite is spelled out for both kinds. */
export function restoreCopy(input: {
	kind: BackupKind;
	serviceName: string;
	volumeName: string | null;
}): {
	title: string;
	warningTitle: string;
	warning: string;
	confirmLabel: string;
} {
	if (input.kind === "volume") {
		const volume = input.volumeName ?? "volume";
		return {
			title: `Restore volume ${volume} of ${input.serviceName}?`,
			warningTitle: "This overwrites the files in the volume.",
			warning:
				"Files in the volume are replaced by the ones in this backup. Anything written after the backup was taken is lost, and files that are not in the backup are removed. Stop the service first, or type its name to restore while it runs.",
			confirmLabel: "Overwrite volume and restore",
		};
	}
	return {
		title: `Restore ${input.serviceName}?`,
		warningTitle: "This overwrites the live database.",
		warning:
			"Everything written after this backup was taken is lost, and connected services may see errors while the data is replaced. Take a fresh backup first if you may need the current data.",
		confirmLabel: "Replace data and restore",
	};
}

/* ----------------------------------------------------------------- schedule */

export interface VolumeScheduleBody {
	serviceId: string;
	targetId: string;
	kind: "volume";
	volumeName: string;
	cron: string;
	retentionCount: number;
	retentionDays: number | null;
	enabled: boolean;
}

/** The upsert body of a volume schedule from the form. Call only after `validateScheduleForm` passed. */
export function toVolumeScheduleBody(
	serviceId: string,
	volumeName: string,
	values: ScheduleFormValues,
): VolumeScheduleBody {
	return {
		serviceId,
		targetId: values.targetId,
		kind: "volume",
		volumeName,
		...toScheduleInput(values),
	};
}

export interface ScheduleKey {
	serviceId: string;
	targetId: string;
	kind: BackupKind;
	volumeName: string | null;
	cron: string;
	retentionCount: number;
	retentionDays: number | null;
	enabled: boolean;
}

export type ScheduleUpsertBody =
	| (Omit<VolumeScheduleBody, "kind"> & { kind: "volume" })
	| {
			serviceId: string;
			targetId: string;
			kind: "database";
			cron: string;
			retentionCount: number;
			retentionDays: number | null;
			enabled: boolean;
	  };

/**
 * An upsert body for an existing schedule row with some fields changed. The kind and volume name always travel
 * with it: leaving them out would turn a volume schedule into a database one.
 */
export function scheduleUpsertBody(
	row: ScheduleKey,
	patch: Partial<Pick<ScheduleKey, "enabled" | "cron" | "retentionCount" | "retentionDays">> = {},
): ScheduleUpsertBody {
	const next = { ...row, ...patch };
	const common = {
		serviceId: next.serviceId,
		targetId: next.targetId,
		cron: next.cron,
		retentionCount: next.retentionCount,
		retentionDays: next.retentionDays,
		enabled: next.enabled,
	};
	if (next.kind === "volume" && next.volumeName !== null) {
		return { ...common, kind: "volume", volumeName: next.volumeName };
	}
	return { ...common, kind: "database" };
}

/** Which of a service's volumes already have a schedule, for the volumes list. */
export function schedulesByVolume<T extends { kind: BackupKind; volumeName: string | null }>(
	schedules: readonly T[],
): Map<string, T[]> {
	const map = new Map<string, T[]>();
	for (const s of schedules) {
		if (s.kind !== "volume" || s.volumeName === null) continue;
		map.set(s.volumeName, [...(map.get(s.volumeName) ?? []), s]);
	}
	return map;
}

/* ------------------------------------------------------------------ subject */

export interface Subject {
	kind: BackupKind;
	serviceId: string;
	volumeName: string;
}

/** What is missing from the choice of database, or service and volume. */
export function validateSubject(subject: Subject): { serviceId?: string; volumeName?: string } {
	const errors: { serviceId?: string; volumeName?: string } = {};
	if (subject.serviceId === "") {
		errors.serviceId = subject.kind === "volume" ? "Pick a service." : "Pick a database.";
	}
	if (subject.kind === "volume" && subject.volumeName === "") errors.volumeName = "Pick a volume.";
	return errors;
}

/** The `backup.run` body: a volume backup names its volume, a database backup must not. */
export function runBody(
	subject: Subject,
	targetId: string,
):
	| { serviceId: string; targetId: string; kind: "database" }
	| { serviceId: string; targetId: string; kind: "volume"; volumeName: string } {
	if (subject.kind === "volume") {
		return {
			serviceId: subject.serviceId,
			targetId,
			kind: "volume",
			volumeName: subject.volumeName,
		};
	}
	return { serviceId: subject.serviceId, targetId, kind: "database" };
}

/** The newest run of each volume, from a list that may be in any order. */
export function latestRunByVolume<
	T extends { volumeName: string | null; startedAt: string; status: string },
>(runs: readonly T[]): Map<string, T> {
	const latest = new Map<string, T>();
	for (const run of runs) {
		if (run.volumeName === null) continue;
		const seen = latest.get(run.volumeName);
		if (!seen || Date.parse(run.startedAt) > Date.parse(seen.startedAt)) {
			latest.set(run.volumeName, run);
		}
	}
	return latest;
}
