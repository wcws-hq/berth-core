import { Cron } from "croner";

const SAMPLED_RUNS = 48;

/** The shortest gap the API accepts between firings, and what the schedule is called in the refusal. */
export interface CronPolicy {
	minIntervalMs: number;
	/** Plural, capitalised: "Backups", "Schedules". */
	noun: string;
}

/** Backups are heavy: the API refuses anything that can fire more often than every 5 minutes. */
export const BACKUP_CRON_POLICY: CronPolicy = { minIntervalMs: 5 * 60_000, noun: "Backups" };

/** "minute", "5 minutes", "30 seconds": the interval as it reads after "every". */
function intervalText(ms: number): string {
	if (ms % 60_000 === 0) {
		const minutes = ms / 60_000;
		return minutes === 1 ? "minute" : `${minutes} minutes`;
	}
	const seconds = Math.round(ms / 1000);
	return seconds === 1 ? "second" : `${seconds} seconds`;
}

export type Frequency = "hourly" | "daily" | "weekly" | "monthly" | "custom";

export interface CronBuilder {
	frequency: Frequency;
	/** 0 to 59 */
	minute: number;
	/** 0 to 23 */
	hour: number;
	/** 0 (Sunday) to 6 */
	weekday: number;
	/** 1 to 28: later days do not exist in every month */
	dayOfMonth: number;
	custom: string;
}

export const DEFAULT_BUILDER: CronBuilder = {
	frequency: "daily",
	minute: 30,
	hour: 2,
	weekday: 1,
	dayOfMonth: 1,
	custom: "",
};

export const WEEKDAYS = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
] as const;

const ALIASES: Record<string, string> = {
	"@hourly": "0 * * * *",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly": "0 0 * * 0",
	"@monthly": "0 0 1 * *",
};

const expandAlias = (expression: string): string =>
	ALIASES[expression.trim().toLowerCase()] ?? expression.trim();

export function builderToCron(b: CronBuilder): string {
	switch (b.frequency) {
		case "hourly":
			return `${b.minute} * * * *`;
		case "daily":
			return `${b.minute} ${b.hour} * * *`;
		case "weekly":
			return `${b.minute} ${b.hour} * * ${b.weekday}`;
		case "monthly":
			return `${b.minute} ${b.hour} ${b.dayOfMonth} * *`;
		case "custom":
			return b.custom.trim();
	}
}

const num = (v: string | undefined, max: number, min = 0): number | null => {
	if (v === undefined || !/^\d{1,2}$/.test(v)) return null;
	const n = Number(v);
	return n >= min && n <= max ? n : null;
};

/** The builder that produces `expression`, or a custom builder when no preset does. */
export function parseCron(expression: string): CronBuilder {
	const expanded = expandAlias(expression);
	const custom: CronBuilder = {
		...DEFAULT_BUILDER,
		frequency: "custom",
		custom: expression.trim(),
	};
	const f = expanded.split(/\s+/);
	if (f.length !== 5) return custom;
	const [m, h, dom, mon, dow] = f;
	const minute = num(m, 59);
	if (minute === null || mon !== "*") return custom;
	if (h === "*" && dom === "*" && dow === "*")
		return { ...DEFAULT_BUILDER, frequency: "hourly", minute };
	const hour = num(h, 23);
	if (hour === null) return custom;
	if (dom === "*" && dow === "*") return { ...DEFAULT_BUILDER, frequency: "daily", minute, hour };
	const weekday = num(dow, 6);
	if (dom === "*" && weekday !== null) {
		return { ...DEFAULT_BUILDER, frequency: "weekly", minute, hour, weekday };
	}
	const dayOfMonth = num(dom, 28, 1);
	if (dow === "*" && dayOfMonth !== null) {
		return { ...DEFAULT_BUILDER, frequency: "monthly", minute, hour, dayOfMonth };
	}
	return custom;
}

const pad = (n: number): string => String(n).padStart(2, "0");
const clock = (h: number, m: number): string => `${pad(h)}:${pad(m)}`;

function ordinal(n: number): string {
	const rest = n % 100;
	if (rest >= 11 && rest <= 13) return `${n}th`;
	return `${n}${["th", "st", "nd", "rd"][n % 10 > 3 ? 0 : n % 10] ?? "th"}`;
}

/**
 * Plain-English reading of the schedules people actually write. Times are UTC, which is how the
 * server evaluates them. Returns null for shapes it does not describe (the preview then shows the
 * next run times instead).
 */
export function describeCron(expression: string): string | null {
	const f = expandAlias(expression).split(/\s+/);
	if (f.length !== 5) return null;
	const [m, h, dom, mon, dow] = f;
	if (
		m === undefined ||
		h === undefined ||
		dom === undefined ||
		mon === undefined ||
		dow === undefined
	) {
		return null;
	}
	if (mon !== "*") return null;

	if (m === "*" && h === "*" && dom === "*" && dow === "*") return "Every minute";
	const step = m.match(/^\*\/(\d{1,2})$/);
	if (step && h === "*" && dom === "*" && dow === "*") {
		const every = Number(step[1]);
		if (every === 1) return "Every minute";
		if (every >= 2) return `Every ${every} minutes`;
	}
	const minute = num(m, 59);
	if (minute === null) return null;
	if (h === "*" && dom === "*" && dow === "*") {
		return minute === 0 ? "Every hour, on the hour" : `Every hour at minute ${minute}`;
	}

	let times: string | null = null;
	const hour = num(h, 23);
	if (hour !== null) times = clock(hour, minute);
	else if (/^\d{1,2}(,\d{1,2})+$/.test(h)) {
		const hours = h.split(",").map((x) => num(x, 23));
		if (hours.every((x): x is number => x !== null)) {
			times = hours.map((x) => clock(x, minute)).join(" and ");
		}
	}
	if (times === null) return null;

	if (dom === "*" && dow === "*") return `Every day at ${times} UTC`;
	if (dom === "*" && dow === "1-5") return `Every weekday at ${times} UTC`;
	const weekday = num(dow, 7);
	if (dom === "*" && weekday !== null) return `Every ${WEEKDAYS[weekday % 7]} at ${times} UTC`;
	const day = num(dom, 31, 1);
	if (dow === "*" && day !== null) return `On the ${ordinal(day)} of every month at ${times} UTC`;
	return null;
}

function compile(expression: string): Cron {
	return new Cron(expandAlias(expression), { timezone: "UTC", paused: true });
}

/** The next `count` firings after `from` (UTC), or [] when the expression is not valid. */
export function nextRuns(expression: string, count: number, from: Date = new Date()): Date[] {
	try {
		return compile(expression).nextRuns(count, from);
	} catch {
		return [];
	}
}

/** Same rules as the API, so the form can refuse what the server would refuse. Null means acceptable. */
export function cronError(
	expression: string,
	from: Date = new Date(),
	policy: CronPolicy = BACKUP_CRON_POLICY,
): string | null {
	const trimmed = expression.trim();
	if (trimmed === "") return "Enter a schedule.";
	if (!trimmed.startsWith("@") && trimmed.split(/\s+/).length !== 5) {
		return "Use five fields: minute hour day-of-month month day-of-week.";
	}
	let runs: Date[];
	try {
		runs = compile(trimmed).nextRuns(SAMPLED_RUNS, from);
	} catch {
		return "That is not a valid cron expression.";
	}
	if (runs.length === 0) return "That schedule never fires.";
	for (let i = 1; i < runs.length; i++) {
		const gap = (runs[i]?.getTime() ?? 0) - (runs[i - 1]?.getTime() ?? 0);
		if (gap < policy.minIntervalMs) {
			return `${policy.noun} cannot be scheduled more often than every ${intervalText(policy.minIntervalMs)}.`;
		}
	}
	return null;
}

export interface ScheduleFormValues {
	targetId: string;
	cron: string;
	retentionCount: string;
	retentionDays: string;
	enabled: boolean;
}

export type ScheduleFormErrors = Partial<
	Record<"targetId" | "cron" | "retentionCount" | "retentionDays", string>
>;

const wholeNumber = (v: string): number | null =>
	/^\d+$/.test(v.trim()) ? Number(v.trim()) : null;

export function validateScheduleForm(values: ScheduleFormValues): ScheduleFormErrors {
	const errors: ScheduleFormErrors = {};
	if (values.targetId === "") errors.targetId = "Pick where backups are stored.";
	const cron = cronError(values.cron);
	if (cron) errors.cron = cron;
	const count = wholeNumber(values.retentionCount);
	if (count === null || count < 1 || count > 365)
		errors.retentionCount = "Keep between 1 and 365 backups.";
	if (values.retentionDays.trim() !== "") {
		const days = wholeNumber(values.retentionDays);
		if (days === null || days < 1 || days > 3650)
			errors.retentionDays = "Between 1 and 3650 days, or leave empty.";
	}
	return errors;
}

export interface ScheduleInput {
	cron: string;
	retentionCount: number;
	retentionDays: number | null;
	enabled: boolean;
}

/** Call only after `validateScheduleForm` returned no errors. */
export function toScheduleInput(values: ScheduleFormValues): ScheduleInput {
	const days = values.retentionDays.trim();
	return {
		cron: values.cron.trim(),
		retentionCount: Number(values.retentionCount.trim()),
		retentionDays: days === "" ? null : Number(days),
		enabled: values.enabled,
	};
}

/** "Keep the last 7 backups, and none older than 30 days." */
export function describeRetention(count: number, days: number | null): string {
	const base = `Keeps the last ${count} ${count === 1 ? "backup" : "backups"}`;
	return days === null
		? `${base}.`
		: `${base}, and none older than ${days} ${days === 1 ? "day" : "days"}.`;
}

const utcFormat = new Intl.DateTimeFormat("en-GB", {
	day: "numeric",
	month: "short",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	timeZone: "UTC",
});

/** "15 Nov 2026, 02:30 UTC": schedule times are UTC, so their displayed firing times are too. */
export const formatUtc = (iso: string): string => `${utcFormat.format(new Date(iso))} UTC`;
