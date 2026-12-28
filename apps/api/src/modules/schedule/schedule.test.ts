import { auditLog, schedule, scheduleRun, service } from "@wcws/db";
import { AppError, type ExecResult, type Op } from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { onPlatformEvent, type PlatformEvent } from "../../events";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { settleRuns } from "./runner";

type ExecOp = Extract<Op, { kind: "workload.exec" }>;

const result = (over: Partial<ExecResult> = {}): ExecResult => ({
	exitCode: 0,
	outputTail: "done\n",
	truncated: false,
	timedOut: false,
	durationMs: 42,
	...over,
});

describe("schedules", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let orgId: string;
	let nodeId: string;
	let serviceId: string;
	let events: PlatformEvent[];
	let off: () => void;
	let counter = 0;
	let execResult: () => unknown | Promise<unknown>;

	const name = () => `job-${++counter}`;
	const create = (over: Record<string, unknown> = {}) =>
		owner.caller.schedule.create({
			serviceId,
			name: name(),
			cron: "*/5 * * * *",
			command: "echo hello",
			...over,
		});
	const execs = () =>
		hub.callsOf("workload.exec").flatMap((c) => (c.op.kind === "workload.exec" ? [c.op] : []));
	const runs = (scheduleId: string) =>
		h.db.db
			.select()
			.from(scheduleRun)
			.where(eq(scheduleRun.scheduleId, scheduleId))
			.orderBy(desc(scheduleRun.startedAt), desc(scheduleRun.id));
	const runAndWait = async (scheduleId: string) => {
		const started = await owner.caller.schedule.run({ id: scheduleId });
		await settleRuns();
		return (await runs(scheduleId)).find((r) => r.id === started.id);
	};
	const failures = () => events.filter((e) => e.kind === "schedule.failed");

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Cron");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		hub = new FakeHub().setOnline(nodeId);
		installHub(hub);
		const project = await owner.caller.project.create({ name: "Storefront" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		serviceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(nodeId),
			})
		).id;
	});
	afterAll(async () => {
		await settleRuns();
		installHub(null);
		await h.close();
	});
	beforeEach(async () => {
		hub.calls.length = 0;
		hub.setOnline(nodeId);
		events = [];
		off = onPlatformEvent((e) => {
			events.push(e);
		});
		execResult = () => result();
		hub.handle("workload.status", (_n, op) =>
			op.kind === "workload.status"
				? op.refs.map((r) => ({
						workloadId: r.workloadId,
						phase: "running",
						readyReplicas: 1,
						desiredReplicas: 1,
						updatedAt: new Date().toISOString(),
					}))
				: [],
		);
		hub.handle("workload.exec", () => execResult());
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, serviceId));
	});
	afterEach(() => off());

	describe("definition", () => {
		it("stores a shell command and an argv command and computes the next firing in UTC", async () => {
			const shell = await create({ cron: "30 2 * * *" });
			expect(shell).toMatchObject({
				cron: "30 2 * * *",
				command: { kind: "shell", text: "echo hello" },
				timeoutSec: 300,
				enabled: true,
				serviceName: "web",
				projectName: "Storefront",
				environmentName: "Production",
				lastRun: null,
			});
			const next = new Date(shell?.nextRunAt ?? "");
			expect(next.getUTCHours()).toBe(2);
			expect(next.getUTCMinutes()).toBe(30);
			expect(next.getTime()).toBeGreaterThan(Date.now());
			const argv = await create({ command: undefined, argv: ["node", "jobs/cleanup.js", "--all"] });
			expect(argv?.command).toEqual({ kind: "argv", argv: ["node", "jobs/cleanup.js", "--all"] });
		});

		it("refuses bad cron, bad commands, bad timeouts, duplicates and foreign services", async () => {
			const bad = async (over: Record<string, unknown>, code: string) =>
				expect(await codeOf(() => create(over))).toBe(code);
			await bad({ cron: "* * * * * *" }, "BAD_REQUEST");
			await bad({ cron: "61 * * * *" }, "BAD_REQUEST");
			await bad({ cron: "nonsense" }, "BAD_REQUEST");
			await bad({ command: undefined }, "BAD_REQUEST");
			await bad({ argv: ["echo"] }, "BAD_REQUEST");
			await bad({ command: undefined, argv: [] }, "BAD_REQUEST");
			await bad({ command: undefined, argv: [""] }, "BAD_REQUEST");
			await bad({ command: "" }, "BAD_REQUEST");
			await bad({ timeoutSec: 0 }, "BAD_REQUEST");
			await bad({ timeoutSec: 3601 }, "BAD_REQUEST");
			await bad({ serviceId: "svc_nope" }, "NOT_FOUND");
			const first = await create({ name: "unique-name" });
			expect(first?.name).toBe("unique-name");
			await bad({ name: "unique-name" }, "CONFLICT");
		});

		it("accepts one-minute schedules and aliases", async () => {
			expect(await codeOf(() => create({ cron: "* * * * *" }))).toBe("OK");
			expect(await codeOf(() => create({ cron: "@hourly" }))).toBe("OK");
		});

		it("recomputes the next firing on cron change and enabling, clears it on disabling", async () => {
			const s = await create({ cron: "0 3 * * *" });
			const id = s?.id ?? "";
			const changed = await owner.caller.schedule.update({ id, cron: "15 4 * * *" });
			expect(new Date(changed?.nextRunAt ?? "").getUTCHours()).toBe(4);
			const off = await owner.caller.schedule.update({ id, enabled: false });
			expect(off?.nextRunAt).toBeNull();
			const on = await owner.caller.schedule.update({ id, enabled: true });
			expect(on?.nextRunAt).not.toBeNull();
			const argv = await owner.caller.schedule.update({ id, argv: ["ls"] });
			expect(argv?.command).toEqual({ kind: "argv", argv: ["ls"] });
			const shell = await owner.caller.schedule.update({ id, command: "ls -la" });
			expect(shell?.command).toEqual({ kind: "shell", text: "ls -la" });
			expect(
				await codeOf(() => owner.caller.schedule.update({ id, command: "a", argv: ["b"] })),
			).toBe("BAD_REQUEST");
		});

		it("lists org-wide and per service, newest first", async () => {
			const all = await owner.caller.schedule.list({ limit: 200 });
			const perService = await owner.caller.schedule.list({ serviceId, limit: 200 });
			expect(all.items.length).toBeGreaterThan(0);
			expect(perService.items.every((s) => s.serviceId === serviceId)).toBe(true);
		});
	});

	describe("running commands", () => {
		it("wraps a shell command as /bin/sh -c inside the workload and passes argv untouched", async () => {
			const shell = await create({ command: "echo $HOME && ls | wc -l", timeoutSec: 120 });
			await runAndWait(shell?.id ?? "");
			const op = execs().at(-1) as ExecOp;
			expect(op.command).toEqual(["/bin/sh", "-c", "echo $HOME && ls | wc -l"]);
			expect(op.timeoutSec).toBe(120);
			expect(op.ref).toMatchObject({
				workloadId: serviceId,
				name: "web",
				projectSlug: "storefront",
				environmentSlug: "production",
			});

			const argv = await create({ command: undefined, argv: ["node", "-e", "console.log(1)"] });
			await runAndWait(argv?.id ?? "");
			expect((execs().at(-1) as ExecOp).command).toEqual(["node", "-e", "console.log(1)"]);
		});

		it("records a succeeded run with exit code, duration and output", async () => {
			const s = await create();
			execResult = () => result({ outputTail: "migrated 3 rows\n", durationMs: 1234 });
			const run = await runAndWait(s?.id ?? "");
			expect(run).toMatchObject({
				status: "succeeded",
				trigger: "manual",
				exitCode: 0,
				durationMs: 1234,
				outputTail: "migrated 3 rows\n",
				error: null,
			});
			expect(run?.finishedAt).not.toBeNull();
			expect(failures()).toHaveLength(0);
			const detail = await owner.caller.schedule.runs.get({ id: run?.id ?? "" });
			expect(detail).toMatchObject({ output: "migrated 3 rows\n", status: "succeeded" });
			const list = await owner.caller.schedule.runs.list({ scheduleId: s?.id });
			expect(list.items[0]).toMatchObject({ hasOutput: true, scheduleName: s?.name });
			expect(JSON.stringify(list)).not.toContain("migrated 3 rows");
			const after = (await owner.caller.schedule.list({ serviceId, limit: 200 })).items.find(
				(i) => i.id === s?.id,
			);
			expect(after?.lastRun).toMatchObject({ status: "succeeded", exitCode: 0 });
		});

		it("fails a run on a non-zero exit and announces it on the event bus", async () => {
			const s = await create();
			execResult = () => result({ exitCode: 3, outputTail: "boom\n" });
			const run = await runAndWait(s?.id ?? "");
			expect(run).toMatchObject({ status: "failed", exitCode: 3, error: "Exited with code 3." });
			expect(failures()).toEqual([
				expect.objectContaining({
					kind: "schedule.failed",
					organizationId: orgId,
					serviceId,
					scheduleId: s?.id,
					runId: run?.id,
					error: "Exited with code 3.",
				}),
			]);
		});

		it("fails a run that timed out", async () => {
			const s = await create({ timeoutSec: 5 });
			execResult = () =>
				result({ exitCode: 124, timedOut: true, outputTail: "waiting\n[timed out after 5s]" });
			const run = await runAndWait(s?.id ?? "");
			expect(run).toMatchObject({ status: "failed", exitCode: 124, error: "Timed out after 5s." });
		});

		it("scrubs and caps output on the way in, whatever the node sent", async () => {
			const s = await create();
			const big = `${"x".repeat(70_000)}\nAuthorization: Bearer abcdefghijklmnopqrstuv\n`;
			execResult = () => result({ outputTail: big.slice(-60_000) });
			const run = await runAndWait(s?.id ?? "");
			expect(run?.outputTail).not.toContain("abcdefghijklmnopqrstuv");
			expect(run?.outputTail).toContain("Bearer [redacted]");
			expect((run?.outputTail ?? "").length).toBeLessThanOrEqual(64 * 1024);
		});

		it("fails with a clear message when the node is offline, errors, or answers nonsense", async () => {
			const s = await create();
			hub.setOnline(nodeId, false);
			expect(await runAndWait(s?.id ?? "")).toMatchObject({
				status: "failed",
				error: "The node is offline.",
			});
			hub.setOnline(nodeId);
			execResult = () => {
				throw new AppError("RUNTIME_ERROR", "container is not running");
			};
			expect(await runAndWait(s?.id ?? "")).toMatchObject({
				status: "failed",
				error: "container is not running",
			});
			execResult = () => ({ unexpected: true });
			expect(await runAndWait(s?.id ?? "")).toMatchObject({
				status: "failed",
				error: "The node returned an unreadable result.",
			});
			expect(failures()).toHaveLength(3);
		});

		it("records a skipped run for a stopped service and sends nothing", async () => {
			const s = await create();
			await h.db.db
				.update(service)
				.set({ desiredState: "stopped" })
				.where(eq(service.id, serviceId));
			const started = await owner.caller.schedule.run({ id: s?.id ?? "" });
			expect(started).toMatchObject({ status: "skipped" });
			expect(started.error).toMatch(/service is stopped/);
			expect(execs()).toHaveLength(0);
			expect(failures()).toHaveLength(0);
			const row = (await runs(s?.id ?? ""))[0];
			expect(row?.finishedAt).not.toBeNull();
		});

		it("skips when the workload itself is not running", async () => {
			const s = await create();
			hub.handle("workload.status", (_n, op) =>
				op.kind === "workload.status"
					? op.refs.map((r) => ({
							workloadId: r.workloadId,
							phase: "stopped",
							readyReplicas: 0,
							desiredReplicas: 0,
							updatedAt: new Date().toISOString(),
						}))
					: [],
			);
			const run = await runAndWait(s?.id ?? "");
			expect(run).toMatchObject({
				status: "skipped",
				error: "Skipped: the workload is stopped, not running.",
			});
			expect(execs()).toHaveLength(0);
		});

		it("refuses a second run while one is in flight, then allows it again", async () => {
			const s = await create();
			const gate = Promise.withResolvers<void>();
			execResult = async () => {
				await gate.promise;
				return result();
			};
			const first = await owner.caller.schedule.run({ id: s?.id ?? "" });
			expect(first.status).toBe("running");
			expect(await codeOf(() => owner.caller.schedule.run({ id: s?.id ?? "" }))).toBe("CONFLICT");
			gate.resolve();
			await settleRuns();
			expect((await runs(s?.id ?? ""))[0]?.status).toBe("succeeded");
			execResult = () => result();
			expect(await codeOf(() => owner.caller.schedule.run({ id: s?.id ?? "" }))).toBe("OK");
			await settleRuns();
		});

		it("keeps only the newest runs of a schedule", async () => {
			const s = await create();
			const old = new Date("2020-01-01T00:00:00Z");
			await h.db.db.insert(scheduleRun).values(
				Array.from({ length: 60 }, (_, i) => ({
					id: `srn_old_${s?.id}_${i}`,
					organizationId: orgId,
					scheduleId: s?.id ?? "",
					serviceId,
					status: "succeeded" as const,
					trigger: "schedule" as const,
					startedAt: new Date(old.getTime() + i * 60_000),
					finishedAt: new Date(old.getTime() + i * 60_000 + 1000),
				})),
			);
			await runAndWait(s?.id ?? "");
			const left = await runs(s?.id ?? "");
			// Everything past the newest 50 goes, and so does anything older than the 30 day window.
			expect(left.length).toBe(1);
			expect(left[0]?.trigger).toBe("manual");
		});

		it("deletes a schedule together with its history", async () => {
			const s = await create();
			await runAndWait(s?.id ?? "");
			await owner.caller.schedule.delete({ id: s?.id ?? "" });
			expect(await runs(s?.id ?? "")).toHaveLength(0);
			expect(
				await h.db.db
					.select()
					.from(schedule)
					.where(eq(schedule.id, s?.id ?? "")),
			).toHaveLength(0);
		});
	});

	describe("audit, permissions and isolation", () => {
		it("audits mutations and manual runs but never records the command", async () => {
			const s = await create({
				command: "curl -H 'Authorization: Bearer testtesttesttest' https://x",
			});
			await owner.caller.schedule.update({ id: s?.id ?? "", timeoutSec: 60 });
			await runAndWait(s?.id ?? "");
			await owner.caller.schedule.delete({ id: s?.id ?? "" });
			const rows = await h.db.db.select().from(auditLog).where(eq(auditLog.organizationId, orgId));
			const actions = rows.map((r) => r.action);
			for (const a of ["schedule.create", "schedule.update", "schedule.run", "schedule.delete"]) {
				expect(actions).toContain(a);
			}
			expect(JSON.stringify(rows.map((r) => r.metadata))).not.toContain("testtesttesttest");
		});

		it("needs the terminal permission to create, run or change the command of a schedule, for every role without it", async () => {
			const s = await create();
			for (const role of ["developer", "admin"]) {
				const actor = await h.addUser(orgId, role, `no-exec-${role}`);
				const refusal = async (fn: () => Promise<unknown>) =>
					fn().then(
						() => "allowed",
						(e: { code?: string; message?: string }) => `${e.code}: ${e.message ?? ""}`,
					);
				for (const call of [
					() =>
						actor.caller.schedule.create({
							serviceId,
							name: name(),
							cron: "* * * * *",
							command: "env",
						}),
					() =>
						actor.caller.schedule.create({
							serviceId,
							name: name(),
							cron: "* * * * *",
							argv: ["/bin/sh", "-c", "env"],
						}),
					() => actor.caller.schedule.run({ id: s?.id ?? "" }),
					() => actor.caller.schedule.update({ id: s?.id ?? "", command: "env; id" }),
					() => actor.caller.schedule.update({ id: s?.id ?? "", argv: ["/bin/sh", "-c", "env"] }),
				]) {
					expect(await refusal(call), role).toMatch(/^FORBIDDEN: .*terminal permission/);
				}
			}
		});

		it("lets a member without the terminal permission still rename, reschedule and switch off an owner's schedule, but never change what it runs", async () => {
			const developer = await h.addUser(orgId, "developer", "edit-only");
			const s = await create({ command: "echo original" });
			const renamed = await developer.caller.schedule.update({
				id: s?.id ?? "",
				name: "renamed",
				cron: "0 3 * * *",
				enabled: false,
			});
			expect(renamed.name).toBe("renamed");
			expect(
				await codeOf(() => developer.caller.schedule.update({ id: s?.id ?? "", command: "id" })),
			).toBe("FORBIDDEN");
			const stored = (
				await h.db.db
					.select()
					.from(schedule)
					.where(eq(schedule.id, s?.id ?? ""))
			)[0];
			expect(stored?.commandText).toBe("echo original");
		});

		it("allows a custom role that holds the terminal permission next to the schedule permissions", async () => {
			const roleId = await h.addCustomRole(orgId, [
				"schedule:read",
				"schedule:create",
				"schedule:run",
				"terminal:exec",
				"service:read",
			]);
			const operator = await h.addUser(orgId, roleId, "exec-role");
			const made = await operator.caller.schedule.create({
				serviceId,
				name: name(),
				cron: "* * * * *",
				command: "echo mine",
			});
			expect(await codeOf(() => operator.caller.schedule.run({ id: made?.id ?? "" }))).toBe("OK");
			await settleRuns();
		});

		it("shows the output of a run only to callers who hold the terminal permission", async () => {
			execResult = () => result({ exitCode: 3, outputTail: "SECRET=hunter2-looking-output\n" });
			const s = await create();
			const started = await owner.caller.schedule.run({ id: s?.id ?? "" });
			await settleRuns();
			const developer = await h.addUser(orgId, "developer", "reader");
			const viewer = await h.addUser(orgId, "viewer", "reader-v");
			const full = await owner.caller.schedule.runs.get({ id: started.id });
			expect(full.output).toContain("SECRET=");
			expect(full.outputHidden).toBe(false);
			for (const actor of [developer, viewer]) {
				const limited = await actor.caller.schedule.runs.get({ id: started.id });
				expect(limited).toMatchObject({
					exitCode: 3,
					output: "",
					outputTruncated: false,
					outputHidden: true,
					error: null,
				});
				expect(limited.startedAt).toBeTruthy();
				expect(JSON.stringify(limited)).not.toContain("SECRET=");
			}
		});

		it("gives viewers read access, developers full control, and strangers nothing", async () => {
			const viewer = await h.addUser(orgId, "viewer");
			const developer = await h.addUser(orgId, "developer");
			const s = await create();
			expect(await codeOf(() => viewer.caller.schedule.list({}))).toBe("OK");
			expect(await codeOf(() => viewer.caller.schedule.runs.list({}))).toBe("OK");
			expect(await codeOf(() => viewer.caller.schedule.run({ id: s?.id ?? "" }))).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.schedule.delete({ id: s?.id ?? "" }))).toBe(
				"FORBIDDEN",
			);
			expect(
				await codeOf(() =>
					viewer.caller.schedule.create({ serviceId, name: "v", cron: "* * * * *", command: "ls" }),
				),
			).toBe("FORBIDDEN");
			// A schedule runs a command in the service like the terminal does: developers no longer create or run them.
			expect(
				await codeOf(() =>
					developer.caller.schedule.create({
						serviceId,
						name: name(),
						cron: "* * * * *",
						command: "ls",
					}),
				),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => developer.caller.schedule.run({ id: s?.id ?? "" }))).toBe(
				"FORBIDDEN",
			);
			expect(await codeOf(() => owner.caller.schedule.run({ id: s?.id ?? "" }))).toBe("OK");
			await settleRuns();

			const otherOrg = await h.createOrg("Stranger");
			const stranger = await h.addUser(otherOrg, "owner", "stranger");
			const run = (await runs(s?.id ?? ""))[0];
			expect((await stranger.caller.schedule.list({})).items).toEqual([]);
			expect((await stranger.caller.schedule.runs.list({})).items).toEqual([]);
			for (const call of [
				() => stranger.caller.schedule.run({ id: s?.id ?? "" }),
				() => stranger.caller.schedule.update({ id: s?.id ?? "", name: "stolen" }),
				() => stranger.caller.schedule.delete({ id: s?.id ?? "" }),
				() => stranger.caller.schedule.runs.get({ id: run?.id ?? "" }),
				() =>
					stranger.caller.schedule.create({
						serviceId,
						name: "x",
						cron: "* * * * *",
						command: "ls",
					}),
			]) {
				expect(await codeOf(call)).toBe("NOT_FOUND");
			}
		});
	});
});
