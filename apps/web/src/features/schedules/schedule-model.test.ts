import { describe, expect, it } from "vitest";
import {
	commandText,
	DEFAULT_TIMEOUT_SEC,
	emptyScheduleForm,
	formatDuration,
	formatSeconds,
	formFromSchedule,
	hasRunningRun,
	lastRunSummary,
	mapScheduleErrors,
	outputLines,
	parseArgv,
	RUN_STATUS,
	runDurationLabel,
	runNowOutcome,
	type ScheduleFormValues,
	type ScheduleSnapshot,
	schedulePatch,
	serviceSchedulesPath,
	toCreateInput,
	validateScheduleForm,
} from "./schedule-model";

const FROM = new Date("2026-03-10T10:00:00Z");

const shellForm = (over: Partial<ScheduleFormValues> = {}): ScheduleFormValues => ({
	...emptyScheduleForm(),
	name: "Nightly cleanup",
	cron: "30 2 * * *",
	shell: "rm -rf /tmp/cache/*",
	...over,
});

const shellSnapshot: ScheduleSnapshot = {
	name: "Nightly cleanup",
	cron: "30 2 * * *",
	command: { kind: "shell", text: "rm -rf /tmp/cache/*" },
	timeoutSec: 300,
	enabled: true,
};

const argvSnapshot: ScheduleSnapshot = {
	...shellSnapshot,
	command: { kind: "argv", argv: ["php", "artisan", "queue:work"] },
};

describe("parseArgv", () => {
	it("splits on lines and keeps inner spacing", () => {
		expect(parseArgv("node\n  --flag \nvalue with spaces")).toEqual([
			"node",
			"  --flag ",
			"value with spaces",
		]);
	});

	it("drops one trailing newline only", () => {
		expect(parseArgv("a\nb\n")).toEqual(["a", "b"]);
		expect(parseArgv("a\nb\n\n")).toEqual(["a", "b", ""]);
	});

	it("keeps a blank line in the middle as an empty argument and reads CRLF", () => {
		expect(parseArgv("echo\r\n\r\nx")).toEqual(["echo", "", "x"]);
	});

	it("is empty for no text", () => {
		expect(parseArgv("")).toEqual([]);
		expect(parseArgv("\n")).toEqual([]);
	});
});

describe("validateScheduleForm", () => {
	it("accepts a complete shell schedule", () => {
		expect(validateScheduleForm(shellForm(), FROM)).toEqual({});
	});

	it("needs a name of 64 characters or fewer", () => {
		expect(validateScheduleForm(shellForm({ name: "  " }), FROM).name).toBeDefined();
		expect(validateScheduleForm(shellForm({ name: "x".repeat(65) }), FROM).name).toMatch(/64/);
		expect(validateScheduleForm(shellForm({ name: "x".repeat(64) }), FROM).name).toBeUndefined();
	});

	it("allows every minute but refuses malformed cron", () => {
		expect(validateScheduleForm(shellForm({ cron: "* * * * *" }), FROM).cron).toBeUndefined();
		expect(validateScheduleForm(shellForm({ cron: "* * * *" }), FROM).cron).toMatch(/five fields/);
		expect(validateScheduleForm(shellForm({ cron: "" }), FROM).cron).toBeDefined();
	});

	it("needs a shell command that is not blank and not too long", () => {
		expect(validateScheduleForm(shellForm({ shell: "  \n " }), FROM).command).toBeDefined();
		expect(validateScheduleForm(shellForm({ shell: "x".repeat(4097) }), FROM).command).toMatch(
			/4096/,
		);
		expect(
			validateScheduleForm(shellForm({ shell: "x".repeat(4096) }), FROM).command,
		).toBeUndefined();
	});

	it("needs an argument list whose first line is the program", () => {
		const argv = (argvText: string) =>
			validateScheduleForm(shellForm({ mode: "argv", argvText }), FROM).command;
		expect(argv("")).toMatch(/program/);
		expect(argv("\nls")).toMatch(/program/);
		expect(argv("ls\n-la")).toBeUndefined();
	});

	it("allows at most 32 arguments", () => {
		const lines = (n: number) => Array.from({ length: n }, (_, i) => `a${i}`).join("\n");
		const check = (n: number) =>
			validateScheduleForm(shellForm({ mode: "argv", argvText: lines(n) }), FROM).command;
		expect(check(32)).toBeUndefined();
		expect(check(33)).toMatch(/32/);
	});

	it("ignores the unused command mode", () => {
		expect(
			validateScheduleForm(shellForm({ mode: "argv", argvText: "ls", shell: "" }), FROM),
		).toEqual({});
	});

	it("keeps the timeout between 1 and 3600 whole seconds", () => {
		const timeout = (timeoutSec: string) =>
			validateScheduleForm(shellForm({ timeoutSec }), FROM).timeoutSec;
		expect(timeout("1")).toBeUndefined();
		expect(timeout("3600")).toBeUndefined();
		expect(timeout("0")).toBeDefined();
		expect(timeout("3601")).toBeDefined();
		expect(timeout("1.5")).toBeDefined();
		expect(timeout("")).toBeDefined();
		expect(timeout("-5")).toBeDefined();
	});
});

describe("toCreateInput", () => {
	it("sends a shell schedule with command only", () => {
		const input = toCreateInput("svc_1", shellForm({ name: " Nightly ", shell: "  ls -la\n" }));
		expect(input).toEqual({
			serviceId: "svc_1",
			name: "Nightly",
			cron: "30 2 * * *",
			command: "ls -la",
			timeoutSec: DEFAULT_TIMEOUT_SEC,
			enabled: true,
		});
		expect("argv" in input).toBe(false);
	});

	it("sends an argument list with argv only", () => {
		const input = toCreateInput(
			"svc_1",
			shellForm({
				mode: "argv",
				argvText: "php\nartisan\n",
				shell: "left over",
				timeoutSec: " 60 ",
			}),
		);
		expect(input.argv).toEqual(["php", "artisan"]);
		expect("command" in input).toBe(false);
		expect(input.timeoutSec).toBe(60);
	});
});

describe("formFromSchedule", () => {
	it("opens a shell schedule in shell mode", () => {
		expect(formFromSchedule(shellSnapshot)).toMatchObject({
			mode: "shell",
			shell: "rm -rf /tmp/cache/*",
			argvText: "",
			timeoutSec: "300",
		});
	});

	it("opens an argument list one argument per line", () => {
		expect(formFromSchedule(argvSnapshot)).toMatchObject({
			mode: "argv",
			argvText: "php\nartisan\nqueue:work",
			shell: "",
		});
	});
});

describe("schedulePatch", () => {
	it("is empty when nothing changed, for both command kinds", () => {
		expect(schedulePatch(shellSnapshot, formFromSchedule(shellSnapshot))).toEqual({});
		expect(schedulePatch(argvSnapshot, formFromSchedule(argvSnapshot))).toEqual({});
	});

	it("sends only the changed fields", () => {
		const form = { ...formFromSchedule(shellSnapshot), name: "Cleanup", timeoutSec: "600" };
		expect(schedulePatch(shellSnapshot, form)).toEqual({ name: "Cleanup", timeoutSec: 600 });
	});

	it("sends a paused schedule and a new cron", () => {
		const form = { ...formFromSchedule(shellSnapshot), enabled: false, cron: " 0 4 * * * " };
		expect(schedulePatch(shellSnapshot, form)).toEqual({ enabled: false, cron: "0 4 * * *" });
	});

	it("sends a changed shell command as command", () => {
		const form = { ...formFromSchedule(shellSnapshot), shell: "echo hi" };
		expect(schedulePatch(shellSnapshot, form)).toEqual({ command: "echo hi" });
	});

	it("sends a changed argument list as argv", () => {
		const form = { ...formFromSchedule(argvSnapshot), argvText: "php\nartisan\nschedule:run" };
		expect(schedulePatch(argvSnapshot, form)).toEqual({ argv: ["php", "artisan", "schedule:run"] });
	});

	it("sends only the new field when the command mode switches", () => {
		const toArgv = { ...formFromSchedule(shellSnapshot), mode: "argv" as const, argvText: "ls" };
		expect(schedulePatch(shellSnapshot, toArgv)).toEqual({ argv: ["ls"] });
		const toShell = { ...formFromSchedule(argvSnapshot), mode: "shell" as const, shell: "ls" };
		expect(schedulePatch(argvSnapshot, toShell)).toEqual({ command: "ls" });
	});

	it("sends the command again when switching back to identical text", () => {
		// the stored command is an argument list, so the same words as a shell line are a change
		const form = { ...formFromSchedule(argvSnapshot), mode: "shell" as const, shell: "php" };
		expect(schedulePatch(argvSnapshot, form).command).toBe("php");
	});
});

describe("mapScheduleErrors", () => {
	it("folds argument paths into the command field and keeps the first message", () => {
		expect(
			mapScheduleErrors({ "argv.0": "The first element is the program to run.", argv: "Too many" }),
		).toEqual({ command: "The first element is the program to run." });
	});

	it("passes other paths through", () => {
		expect(mapScheduleErrors({ cron: "Bad", "": "Failed" })).toEqual({ cron: "Bad", "": "Failed" });
	});
});

describe("commandText", () => {
	it("shows a shell command as written", () => {
		expect(commandText({ kind: "shell", text: "a && b" })).toBe("a && b");
	});

	it("quotes only the arguments that need it", () => {
		expect(
			commandText({ kind: "argv", argv: ["node", "--name=app", "hello world", "it's", ""] }),
		).toBe("node --name=app 'hello world' 'it'\\''s' ''");
	});
});

describe("durations", () => {
	it.each([
		[0, "0 s"],
		[45, "45 s"],
		[300, "5 min"],
		[125, "2 min 05 s"],
		[3600, "1 h"],
		[5400, "1 h 30 min"],
	])("formats %i seconds as %s", (seconds, text) => {
		expect(formatSeconds(seconds)).toBe(text);
	});

	it.each([
		[null, "-"],
		[-1, "-"],
		[820, "820 ms"],
		[42_000, "42 s"],
		[187_000, "3 min 07 s"],
		[4_320_000, "1 h 12 min"],
	])("formats %s ms as %s", (ms, text) => {
		expect(formatDuration(ms)).toBe(text);
	});

	it("labels a live run and an unmeasured one", () => {
		expect(runDurationLabel({ status: "running", durationMs: null })).toBe("Running");
		expect(runDurationLabel({ status: "skipped", durationMs: null })).toBe("-");
		expect(runDurationLabel({ status: "succeeded", durationMs: 1500 })).toBe("2 s");
	});
});

describe("run status presentation", () => {
	it("gives every status a label and a tone", () => {
		expect(RUN_STATUS.running).toEqual({ label: "Running", tone: "accent" });
		expect(RUN_STATUS.succeeded.tone).toBe("success");
		expect(RUN_STATUS.failed.tone).toBe("danger");
		expect(RUN_STATUS.skipped).toEqual({ label: "Skipped", tone: "neutral" });
	});

	it("detects a run in flight", () => {
		expect(hasRunningRun([{ status: "succeeded" }, { status: "running" }])).toBe(true);
		expect(hasRunningRun([{ status: "failed" }, { status: "skipped" }])).toBe(false);
		expect(hasRunningRun([])).toBe(false);
	});
});

describe("lastRunSummary", () => {
	const now = Date.parse("2026-03-10T12:00:00Z");

	it("says so when a schedule never ran", () => {
		expect(lastRunSummary(null, now)).toEqual({
			status: null,
			label: "Never run",
			tone: "neutral",
			detail: null,
		});
	});

	it("shows how long ago it succeeded", () => {
		expect(
			lastRunSummary({ status: "succeeded", at: "2026-03-10T09:00:00Z", exitCode: 0 }, now),
		).toEqual({ status: "succeeded", label: "Succeeded", tone: "success", detail: "3h ago" });
	});

	it("adds the exit code of a failure", () => {
		expect(
			lastRunSummary({ status: "failed", at: "2026-03-10T11:30:00Z", exitCode: 2 }, now).detail,
		).toBe("30m ago, exit 2");
		expect(
			lastRunSummary({ status: "failed", at: "2026-03-10T11:30:00Z", exitCode: null }, now).detail,
		).toBe("30m ago");
	});
});

describe("runNowOutcome", () => {
	it("explains a skipped run with the server's reason", () => {
		expect(runNowOutcome({ status: "skipped", error: "The service is stopped." })).toEqual({
			kind: "skipped",
			title: "Run skipped",
			description: "The service is stopped.",
		});
	});

	it("falls back to a plain reason when the server gave none", () => {
		const outcome = runNowOutcome({ status: "skipped", error: null });
		expect(outcome.kind === "skipped" && outcome.description).toMatch(/stopped/);
	});

	it("reports a started run", () => {
		expect(runNowOutcome({ status: "running", error: null })).toEqual({
			kind: "started",
			title: "Started",
		});
	});
});

describe("outputLines", () => {
	it("splits output into numbered lines without a phantom last line", () => {
		expect(outputLines("one\ntwo\n")).toEqual([
			{ id: 0, text: "one" },
			{ id: 1, text: "two" },
		]);
		expect(outputLines("")).toEqual([]);
	});
});

describe("serviceSchedulesPath", () => {
	it("opens the service on its Schedules tab", () => {
		expect(serviceSchedulesPath("prj_1", "svc_2")).toBe(
			"/projects/prj_1/services/svc_2?tab=schedules",
		);
	});
});
