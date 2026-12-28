import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { EXEC_ARG_MAX, EXEC_ARGV_MAX, EXEC_TIMEOUT_MAX_SEC } from "@wcws/shared";
import { type CronPolicy, cronError } from "@/features/backups/cron-model";
import { relativeTime } from "@/features/services/format";

type Outputs = inferRouterOutputs<AppRouter>["schedule"];
export type ScheduleDto = Outputs["list"]["items"][number];
type RunDto = Outputs["runs"]["list"]["items"][number];
export type RunDetailDto = Outputs["runs"]["get"];
export type RunStatus = RunDto["status"];
export type RunTrigger = RunDto["trigger"];
export type ScheduleCommand = ScheduleDto["command"];

/** Five-field cron has one minute resolution, so only malformed or never-firing expressions are refused. */
export const SCHEDULE_CRON_POLICY: CronPolicy = { minIntervalMs: 60_000, noun: "Schedules" };

const MAX_NAME_LENGTH = 64;
/** Longest shell command the API stores. */
const MAX_SHELL_COMMAND = 4096;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = EXEC_TIMEOUT_MAX_SEC;
export const DEFAULT_TIMEOUT_SEC = 300;
const MAX_ARGV = EXEC_ARGV_MAX;
const MAX_ARG_LENGTH = EXEC_ARG_MAX;
/** The API keeps only the end of a run's output. */
export const OUTPUT_LIMIT_LABEL = "64 KiB";

export type CommandMode = "shell" | "argv";

export interface ScheduleFormValues {
	name: string;
	cron: string;
	mode: CommandMode;
	/** Shell command line, run by /bin/sh inside the container. */
	shell: string;
	/** One argument per line; the first line is the program. */
	argvText: string;
	/** Kept as typed so a half-edited field is not rewritten under the cursor. */
	timeoutSec: string;
	enabled: boolean;
}

export type ScheduleFormErrors = Partial<
	Record<"name" | "cron" | "command" | "timeoutSec", string>
>;

export function emptyScheduleForm(): ScheduleFormValues {
	return {
		name: "",
		cron: "0 * * * *",
		mode: "shell",
		shell: "",
		argvText: "",
		timeoutSec: String(DEFAULT_TIMEOUT_SEC),
		enabled: true,
	};
}

/** What the dialog needs to know about an existing schedule. */
export interface ScheduleSnapshot {
	name: string;
	cron: string;
	command: ScheduleCommand;
	timeoutSec: number;
	enabled: boolean;
}

/** One argument per line. Only a single trailing newline is dropped: a blank line is an empty argument. */
export function parseArgv(text: string): string[] {
	const unified = text.replace(/\r\n?/g, "\n");
	const body = unified.endsWith("\n") ? unified.slice(0, -1) : unified;
	return body === "" ? [] : body.split("\n");
}

export function formFromSchedule(s: ScheduleSnapshot): ScheduleFormValues {
	const base = {
		name: s.name,
		cron: s.cron,
		timeoutSec: String(s.timeoutSec),
		enabled: s.enabled,
	};
	return s.command.kind === "shell"
		? { ...base, mode: "shell", shell: s.command.text, argvText: "" }
		: { ...base, mode: "argv", shell: "", argvText: s.command.argv.join("\n") };
}

/** Same rules as the API, so the form refuses what the server would refuse. */
export function validateScheduleForm(
	values: ScheduleFormValues,
	from: Date = new Date(),
): ScheduleFormErrors {
	const errors: ScheduleFormErrors = {};

	const name = values.name.trim();
	if (name === "") errors.name = "Give the schedule a name.";
	else if (name.length > MAX_NAME_LENGTH) {
		errors.name = `Use ${MAX_NAME_LENGTH} characters or fewer.`;
	}

	const cron = cronError(values.cron, from, SCHEDULE_CRON_POLICY);
	if (cron) errors.cron = cron;

	if (values.mode === "shell") {
		const text = values.shell.trim();
		if (text === "") errors.command = "Enter the command to run.";
		else if (text.length > MAX_SHELL_COMMAND) {
			errors.command = `Use ${MAX_SHELL_COMMAND} characters or fewer.`;
		}
	} else {
		const argv = parseArgv(values.argvText);
		if (argv.length === 0 || argv[0] === "") {
			errors.command = "The first line is the program to run.";
		} else if (argv.length > MAX_ARGV) {
			errors.command = `Use at most ${MAX_ARGV} lines: the program and ${MAX_ARGV - 1} arguments.`;
		} else if (argv.some((a) => a.length > MAX_ARG_LENGTH)) {
			errors.command = `Each argument can be at most ${MAX_ARG_LENGTH} characters.`;
		}
	}

	const timeoutText = values.timeoutSec.trim();
	const timeout = /^\d+$/.test(timeoutText) ? Number(timeoutText) : null;
	if (timeout === null || timeout < MIN_TIMEOUT_SEC || timeout > MAX_TIMEOUT_SEC) {
		errors.timeoutSec = `Whole seconds, ${MIN_TIMEOUT_SEC} to ${MAX_TIMEOUT_SEC}.`;
	}
	return errors;
}

export interface ScheduleCreatePayload {
	serviceId: string;
	name: string;
	cron: string;
	command?: string;
	argv?: string[];
	timeoutSec: number;
	enabled: boolean;
}

/** The new command, as exactly one of the API's two fields. */
function commandFields(values: ScheduleFormValues): { command: string } | { argv: string[] } {
	return values.mode === "shell"
		? { command: values.shell.trim() }
		: { argv: parseArgv(values.argvText) };
}

/** Call only after `validateScheduleForm` returned no errors. */
export function toCreateInput(
	serviceId: string,
	values: ScheduleFormValues,
): ScheduleCreatePayload {
	return {
		serviceId,
		name: values.name.trim(),
		cron: values.cron.trim(),
		...commandFields(values),
		timeoutSec: Number(values.timeoutSec.trim()),
		enabled: values.enabled,
	};
}

export interface SchedulePatch {
	name?: string;
	cron?: string;
	command?: string;
	argv?: string[];
	timeoutSec?: number;
	enabled?: boolean;
}

const sameArgv = (a: readonly string[], b: readonly string[]): boolean =>
	a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Only what changed. Switching between a shell line and an argument list sends the new field alone;
 * the API swaps the stored command for it. Call only after validation passed.
 */
export function schedulePatch(
	original: ScheduleSnapshot,
	values: ScheduleFormValues,
): SchedulePatch {
	const patch: SchedulePatch = {};
	const name = values.name.trim();
	if (name !== original.name) patch.name = name;
	const cron = values.cron.trim();
	if (cron !== original.cron) patch.cron = cron;

	if (values.mode === "shell") {
		const text = values.shell.trim();
		if (original.command.kind !== "shell" || original.command.text !== text) patch.command = text;
	} else {
		const argv = parseArgv(values.argvText);
		if (original.command.kind !== "argv" || !sameArgv(original.command.argv, argv)) {
			patch.argv = argv;
		}
	}

	const timeoutSec = Number(values.timeoutSec.trim());
	if (timeoutSec !== original.timeoutSec) patch.timeoutSec = timeoutSec;
	if (values.enabled !== original.enabled) patch.enabled = values.enabled;
	return patch;
}

/**
 * Server field paths to form fields. Argument problems arrive as `argv` or `argv.N`; a command that
 * is neither or both arrives under `command`. Anything unknown stays under its own path.
 */
export function mapScheduleErrors(raw: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [path, message] of Object.entries(raw)) {
		const key = path === "argv" || path.startsWith("argv.") ? "command" : path;
		out[key] ??= message;
	}
	return out;
}

/* ----------------------------------------------------------------- display */

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** An argument as a shell would need it written, so an argument list reads like a command line. */
function quoteArg(arg: string): string {
	if (arg !== "" && SHELL_SAFE.test(arg)) return arg;
	return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** What to show for a stored command: the shell line itself, or the arguments quoted and joined. */
export function commandText(command: ScheduleCommand): string {
	return command.kind === "shell" ? command.text : command.argv.map(quoteArg).join(" ");
}

/** "45 s", "5 min", "1 h 30 min", "2 min 05 s": a timeout or duration in whole seconds. */
export function formatSeconds(total: number): string {
	const secs = Math.max(0, Math.round(total));
	if (secs < 60) return `${secs} s`;
	const hours = Math.floor(secs / 3600);
	const minutes = Math.floor((secs % 3600) / 60);
	const rest = secs % 60;
	if (hours > 0) return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
	return rest === 0 ? `${minutes} min` : `${minutes} min ${String(rest).padStart(2, "0")} s`;
}

/** "820 ms", "42 s", "3 min 07 s". A dash while a duration is not known. */
export function formatDuration(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms) || ms < 0) return "-";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const total = Math.round(ms / 1000);
	if (total < 60) return `${total} s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes} min ${String(total % 60).padStart(2, "0")} s`;
	return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

export type RunTone = "accent" | "success" | "danger" | "neutral";

export const RUN_STATUS: Record<RunStatus, { label: string; tone: RunTone }> = {
	running: { label: "Running", tone: "accent" },
	succeeded: { label: "Succeeded", tone: "success" },
	failed: { label: "Failed", tone: "danger" },
	skipped: { label: "Skipped", tone: "neutral" },
};

export const RUN_STATUS_FILTERS: readonly { value: RunStatus; label: string }[] = [
	{ value: "running", label: RUN_STATUS.running.label },
	{ value: "succeeded", label: RUN_STATUS.succeeded.label },
	{ value: "failed", label: RUN_STATUS.failed.label },
	{ value: "skipped", label: RUN_STATUS.skipped.label },
];

export const TRIGGER_LABEL: Record<RunTrigger, string> = {
	schedule: "Scheduled",
	manual: "Manual",
};

/** The duration column: the measured time, "Running" for a live run, a dash otherwise. */
export function runDurationLabel(run: { status: RunStatus; durationMs: number | null }): string {
	if (run.durationMs !== null) return formatDuration(run.durationMs);
	return run.status === "running" ? "Running" : "-";
}

export interface LastRunSummary {
	status: RunStatus | null;
	label: string;
	tone: RunTone;
	/** "3h ago", plus the exit code of a failure ("3h ago, exit 2"). Null when it never ran. */
	detail: string | null;
}

export function lastRunSummary(
	last: ScheduleDto["lastRun"],
	now: number = Date.now(),
): LastRunSummary {
	if (last === null) return { status: null, label: "Never run", tone: "neutral", detail: null };
	const { label, tone } = RUN_STATUS[last.status];
	const when = relativeTime(last.at, now);
	const detail =
		last.status === "failed" && last.exitCode !== null ? `${when}, exit ${last.exitCode}` : when;
	return { status: last.status, label, tone, detail };
}

/** True while any run is in flight: the lists poll for as long as this holds. */
export function hasRunningRun(runs: readonly { status: RunStatus }[]): boolean {
	return runs.some((r) => r.status === "running");
}

export const RUN_POLL_MS = 2000;

export type RunNowOutcome =
	| { kind: "started"; title: string }
	| { kind: "skipped"; title: string; description: string };

/** A stopped service records the run as skipped with the reason in `error`; anything else has started. */
export function runNowOutcome(run: { status: RunStatus; error: string | null }): RunNowOutcome {
	if (run.status === "skipped") {
		return {
			kind: "skipped",
			title: "Run skipped",
			description: run.error ?? "The service is stopped, so nothing was run.",
		};
	}
	return { kind: "started", title: "Started" };
}

/** Output as the viewer's lines. A trailing newline does not make an extra empty line. */
export function outputLines(output: string): { id: number; text: string }[] {
	if (output === "") return [];
	const body = output.replace(/\r\n/g, "\n").replace(/\n$/, "");
	return body.split("\n").map((text, id) => ({ id, text }));
}

/** Link to a schedule's service on its Schedules tab. */
export function serviceSchedulesPath(projectId: string, serviceId: string): string {
	return `/projects/${projectId}/services/${serviceId}?tab=schedules`;
}
