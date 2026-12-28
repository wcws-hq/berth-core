import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { auditLog, backupRun, backupSchedule } from "@wcws/db";
import { AppError } from "@wcws/shared";
import { Decrypter } from "age-encryption";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { subscribeBackupEvents } from "./events";
import { applyRetention, executeRun, settleBackups } from "./runner";
import { BackupScheduler } from "./scheduler";
import { runtimeOf } from "./service";
import { type FakeAgentState, installFakeAgent } from "./testing";

describe("volume backups", () => {
	let h: Harness;
	let hub: FakeHub;
	let agent: FakeAgentState;
	let orgId: string;
	let owner: Actor;
	let viewer: Actor;
	let other: Actor;
	let nodeId: string;
	let appId: string;
	let dbId: string;
	let plainId: string;
	let targetId: string;
	let content: Buffer;

	const volumeKey = () => `${appId}/data`;
	const objectFile = (key: string) => join(h.dataDir, "backups", "nightly", key);
	const runsOf = async () => (await owner.caller.backup.runs.list({ limit: 200 })).items;
	const finished = async (runId: string) => {
		await settleBackups();
		return (await runsOf()).find((r) => r.id === runId);
	};
	const backUp = async () => {
		const run = await owner.caller.backup.run({
			serviceId: appId,
			targetId,
			kind: "volume",
			volumeName: "data",
		});
		const done = await finished(run.id);
		if (done?.status !== "succeeded") throw new Error(`backup failed: ${done?.error}`);
		return done;
	};

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Volumes");
		owner = await h.addUser(orgId, "owner");
		viewer = await h.addUser(orgId, "viewer");
		nodeId = await h.addNode(orgId);
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
		hub = new FakeHub().setOnline(nodeId);
		installHub(hub);
		agent = installFakeAgent(hub, h.dataDir);
		setDeployEngine(new RecordingEngine(h.db.db));

		const project = await owner.caller.project.create({ name: "Files" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		appId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "cms",
				spec: sampleSpec(nodeId, {
					volumes: [{ name: "data", mountPath: "/var/data", sizeGiB: 1 }],
				}),
			})
		).id;
		plainId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "plain",
				spec: sampleSpec(nodeId),
			})
		).id;
		dbId = (
			await owner.caller.database.create({
				environmentId: env.id,
				nodeId,
				engine: "postgres",
				name: "orders",
			})
		).id;
		targetId = (
			await owner.caller.backup.destination.create({
				kind: "local",
				name: "nightly",
				path: "nightly",
			})
		).id;
	});
	afterAll(async () => {
		await settleBackups();
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});
	beforeEach(async () => {
		content = randomBytes(50_000);
		agent.volumes.set(volumeKey(), content);
		agent.failNextRun = null;
		agent.reportObjectKey = null;
		agent.phase = "running";
		agent.volumeRuns.length = 0;
		agent.volumeRestores.length = 0;
		await h.db.db.delete(backupRun).where(eq(backupRun.organizationId, orgId));
		await h.db.db.delete(backupSchedule).where(eq(backupSchedule.organizationId, orgId));
	});

	describe("schedules", () => {
		it("creates one schedule per volume and destination, next to a database schedule", async () => {
			const first = await owner.caller.backup.schedule.upsert({
				serviceId: appId,
				targetId,
				kind: "volume",
				volumeName: "data",
				cron: "0 3 * * *",
				retentionCount: 5,
			});
			expect(first).toMatchObject({ kind: "volume", volumeName: "data", retentionCount: 5 });
			const again = await owner.caller.backup.schedule.upsert({
				serviceId: appId,
				targetId,
				kind: "volume",
				volumeName: "data",
				cron: "0 4 * * *",
				retentionCount: 2,
			});
			expect(again.id).toBe(first.id);
			expect(again).toMatchObject({ cron: "0 4 * * *", retentionCount: 2 });

			const db = await owner.caller.backup.schedule.upsert({
				serviceId: dbId,
				targetId,
				cron: "0 3 * * *",
			});
			expect(db).toMatchObject({ kind: "database", volumeName: null });
			expect(db.id).not.toBe(first.id);
			const listed = await owner.caller.backup.schedule.list({ limit: 50 });
			expect(listed.items.map((s) => s.kind).sort()).toEqual(["database", "volume"]);

			const trail = await owner.caller.audit.list({ action: "backup.create", resourceId: appId });
			expect(trail.items[0]?.metadata).toMatchObject({ kind: "volume", volumeName: "data" });
		});

		it("refuses a volume the service does not have, a missing or surplus volume name, and foreign services", async () => {
			const base = { serviceId: appId, targetId, cron: "0 3 * * *" };
			expect(
				await codeOf(() =>
					owner.caller.backup.schedule.upsert({ ...base, kind: "volume", volumeName: "nope" }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.backup.schedule.upsert({
						...base,
						serviceId: plainId,
						kind: "volume",
						volumeName: "data",
					}),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => owner.caller.backup.schedule.upsert({ ...base, kind: "volume" })),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => owner.caller.backup.schedule.upsert({ ...base, volumeName: "data" })),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					other.caller.backup.schedule.upsert({ ...base, kind: "volume", volumeName: "data" }),
				),
			).toBe("NOT_FOUND");
		});

		it("runs a due volume schedule through the scheduler and applies its retention", async () => {
			const schedule = await owner.caller.backup.schedule.upsert({
				serviceId: appId,
				targetId,
				kind: "volume",
				volumeName: "data",
				cron: "0 3 * * *",
				retentionCount: 1,
			});
			const clock = new Date();
			await h.db.db
				.update(backupSchedule)
				.set({ nextRunAt: new Date(clock.getTime() - 60_000) })
				.where(eq(backupSchedule.id, schedule.id));
			const scheduler = new BackupScheduler(runtimeOf({ deps: h.deps }), { now: () => clock });
			expect(await scheduler.tick()).toBe(1);
			await settleBackups();
			const [first] = await runsOf();
			expect(first).toMatchObject({
				kind: "volume",
				volumeName: "data",
				trigger: "schedule",
				status: "succeeded",
			});
			expect(agent.volumeRuns).toHaveLength(1);

			// A second successful run pushes the first beyond retentionCount 1: its object goes, the newest stays.
			const [row] = await h.db.db
				.select()
				.from(backupRun)
				.where(eq(backupRun.id, first?.id ?? ""));
			const id = "brn_second_volume_run";
			await h.db.db.insert(backupRun).values({
				id,
				organizationId: orgId,
				serviceId: appId,
				scheduleId: schedule.id,
				targetId,
				kind: "volume",
				volumeName: "data",
				status: "running",
				trigger: "schedule",
				startedAt: new Date(clock.getTime() + 1_000),
			});
			await executeRun(runtimeOf({ deps: h.deps }), {
				id,
				organizationId: orgId,
				serviceId: appId,
				targetId,
				scheduleId: schedule.id,
				kind: "volume",
				volumeName: "data",
			});
			const remaining = await runsOf();
			expect(remaining.map((r) => r.id)).toEqual([id]);
			await expect(readFile(objectFile(row?.objectKey ?? ""))).rejects.toThrow();
		});

		it("reports a volume that was dropped from the spec as a failed scheduled run", async () => {
			const schedule = await owner.caller.backup.schedule.upsert({
				serviceId: appId,
				targetId,
				kind: "volume",
				volumeName: "data",
				cron: "0 3 * * *",
			});
			const clock = new Date();
			await h.db.db
				.update(backupSchedule)
				.set({ volumeName: "gone", nextRunAt: new Date(clock.getTime() - 60_000) })
				.where(eq(backupSchedule.id, schedule.id));
			await new BackupScheduler(runtimeOf({ deps: h.deps }), { now: () => clock }).tick();
			await settleBackups();
			const [run] = await runsOf();
			expect(run).toMatchObject({ status: "failed", volumeName: "gone" });
			expect(run?.error).toMatch(/no volume named "gone"/);
			expect(agent.volumeRuns).toHaveLength(0);
		});
	});

	describe("runs", () => {
		it("archives the volume on the service's node: encrypted, recorded with its digest, audited", async () => {
			const events: Array<{ kind: string; status: string; volume: string | null | undefined }> = [];
			const stop = new AbortController();
			const watching = (async () => {
				for await (const e of subscribeBackupEvents(
					(x) => x.organizationId === orgId,
					stop.signal,
				)) {
					events.push({ kind: e.kind, status: e.status, volume: e.volume });
				}
			})();
			const run = await backUp().finally(() => stop.abort());
			await watching;
			expect(run).toMatchObject({ kind: "volume", volumeName: "data", status: "succeeded" });
			expect(run.objectKey).toMatch(new RegExp(`/cms/volumes/data/.*-${run.id}\\.tar\\.age$`));
			expect(events).toEqual([
				{ kind: "backup", status: "running", volume: "data" },
				{ kind: "backup", status: "succeeded", volume: "data" },
			]);

			const [op] = agent.volumeRuns;
			expect(op).toMatchObject({
				volume: "data",
				mountPath: "/var/data",
				destination: { type: "local", path: "nightly" },
				ref: { workloadId: appId, name: "cms" },
			});
			expect(op?.ageRecipient).toBe((await owner.caller.backup.key.get()).recipient);
			const [row] = await h.db.db.select().from(backupRun).where(eq(backupRun.id, run.id));
			expect(row?.sha256).toMatch(/^[0-9a-f]{64}$/);

			const cipher = await readFile(objectFile(run.objectKey ?? ""));
			expect(cipher.includes(content.subarray(1_000, 1_100))).toBe(false);
			const { identity } = await owner.caller.backup.key.reveal();
			const d = new Decrypter();
			d.addIdentity(identity);
			expect(Buffer.from(await d.decrypt(cipher)).equals(content)).toBe(true);

			const trail = await owner.caller.audit.list({ action: "backup.run", resourceId: appId });
			expect(trail.items[0]?.metadata).toMatchObject({
				runId: run.id,
				kind: "volume",
				volumeName: "data",
			});
		});

		it("filters the run list by kind", async () => {
			await backUp();
			const db = await owner.caller.backup.run({ serviceId: dbId, targetId });
			await finished(db.id);
			const volumes = await owner.caller.backup.runs.list({ limit: 50, kind: "volume" });
			expect(volumes.items.map((r) => r.kind)).toEqual(["volume"]);
			const databases = await owner.caller.backup.runs.list({ limit: 50, kind: "database" });
			expect(databases.items.map((r) => r.kind)).toEqual(["database"]);
		});

		it("rejects bad requests before a row exists", async () => {
			const base = { serviceId: appId, targetId };
			expect(
				await codeOf(() =>
					owner.caller.backup.run({ ...base, kind: "volume", volumeName: "nope" }),
				),
			).toBe("BAD_REQUEST");
			expect(await codeOf(() => owner.caller.backup.run({ ...base, kind: "volume" }))).toBe(
				"BAD_REQUEST",
			);
			expect(await codeOf(() => owner.caller.backup.run(base))).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					other.caller.backup.run({ ...base, kind: "volume", volumeName: "data" }),
				),
			).toBe("NOT_FOUND");
			hub.setOnline(nodeId, false);
			try {
				expect(
					await codeOf(() =>
						owner.caller.backup.run({ ...base, kind: "volume", volumeName: "data" }),
					),
				).toBe("SERVICE_UNAVAILABLE");
			} finally {
				hub.setOnline(nodeId);
			}
			expect(await runsOf()).toHaveLength(0);
		});

		it("refuses a second run while one is running", async () => {
			const gate = Promise.withResolvers<void>();
			agent.holdRun = gate.promise;
			try {
				const first = await owner.caller.backup.run({
					serviceId: appId,
					targetId,
					kind: "volume",
					volumeName: "data",
				});
				expect(
					await codeOf(() =>
						owner.caller.backup.run({
							serviceId: appId,
							targetId,
							kind: "volume",
							volumeName: "data",
						}),
					),
				).toBe("CONFLICT");
				gate.resolve();
				expect((await finished(first.id))?.status).toBe("succeeded");
			} finally {
				gate.resolve();
				agent.holdRun = null;
			}
		});

		it("records a node failure on the run with a scrubbed message", async () => {
			agent.failNextRun = new AppError("RUNTIME_ERROR", "tar exited with code 2: read error");
			const run = await owner.caller.backup.run({
				serviceId: appId,
				targetId,
				kind: "volume",
				volumeName: "data",
			});
			const done = await finished(run.id);
			expect(done?.status).toBe("failed");
			expect(done?.error).toContain("tar exited with code 2");
		});

		it("does not trust an object key outside the volume's own path: not stored, not restored, not deleted", async () => {
			agent.reportObjectKey = "acme/x/y/other/volumes/data/20260101T000000Z-brn_x.tar.age";
			const lying = await owner.caller.backup.run({
				serviceId: appId,
				targetId,
				kind: "volume",
				volumeName: "data",
			});
			const failed = await finished(lying.id);
			agent.reportObjectKey = null;
			expect(failed).toMatchObject({ status: "failed", objectKey: null });
			expect(failed?.error).toMatch(/not stored under this volume's own path/);

			const good = await backUp();
			const key = good.objectKey ?? "";
			const deletesBefore = hub.callsOf("backup.delete").length;
			const shapes: Record<string, string> = {
				database: key.replace("/volumes/data/", "/").replace(".tar.age", ".age"),
				"another volume": key.replace("/volumes/data/", "/volumes/other/"),
				traversal: key.replace("/volumes/data/", "/volumes/data/../"),
				"wrong suffix": key.replace(".tar.age", ".age"),
				"nested file": key.replace("/volumes/data/", "/volumes/data/sub/"),
			};
			for (const [label, tampered] of Object.entries(shapes)) {
				await h.db.db
					.update(backupRun)
					.set({ objectKey: tampered })
					.where(eq(backupRun.id, good.id));
				expect(
					await codeOf(() => owner.caller.backup.restore({ runId: good.id, confirm: "cms" })),
					label,
				).toBe("BAD_GATEWAY");
				expect(await codeOf(() => owner.caller.backup.delete({ runId: good.id })), label).toBe(
					"BAD_GATEWAY",
				);
			}
			expect(agent.volumeRestores).toHaveLength(0);
			expect(hub.callsOf("backup.delete")).toHaveLength(deletesBefore);
		});

		it("refuses database-shaped objects for a database run when the node answers with a volume key", async () => {
			const good = await backUp();
			agent.reportObjectKey = good.objectKey;
			const run = await owner.caller.backup.run({ serviceId: dbId, targetId });
			const done = await finished(run.id);
			expect(done?.status).toBe("failed");
			expect(done?.error).toMatch(/not stored under this database's own path/);
		});
	});

	describe("restore", () => {
		it("replaces a running service's volume only with the service name as confirm; asynchronous and audited", async () => {
			const run = await backUp();
			expect(await codeOf(() => owner.caller.backup.restore({ runId: run.id }))).toBe("CONFLICT");
			expect(
				await codeOf(() => owner.caller.backup.restore({ runId: run.id, confirm: "wrong" })),
			).toBe("CONFLICT");
			expect(agent.volumeRestores).toHaveLength(0);

			agent.volumes.set(volumeKey(), Buffer.from("changed since"));
			const gate = Promise.withResolvers<void>();
			agent.holdRestore = gate.promise;
			try {
				const result = await owner.caller.backup.restore({ runId: run.id, confirm: "cms" });
				expect(result).toMatchObject({
					ok: true,
					runId: run.id,
					serviceId: appId,
					status: "running",
				});
				const during = (await runsOf()).find((r) => r.id === run.id);
				expect(during).toMatchObject({ restoreStatus: "running" });

				// Neither a second restore nor a new backup may touch the service meanwhile.
				expect(
					await codeOf(() => owner.caller.backup.restore({ runId: run.id, confirm: "cms" })),
				).toBe("CONFLICT");
				expect(
					await codeOf(() =>
						owner.caller.backup.run({
							serviceId: appId,
							targetId,
							kind: "volume",
							volumeName: "data",
						}),
					),
				).toBe("CONFLICT");
				const second = await backUpAnother();
				expect(
					await codeOf(() => owner.caller.backup.restore({ runId: second, confirm: "cms" })),
				).toBe("CONFLICT");
				gate.resolve();
				const after = await finished(run.id);
				expect(after).toMatchObject({ restoreStatus: "succeeded", restoreError: null });
			} finally {
				gate.resolve();
				agent.holdRestore = null;
			}
			expect(agent.volumes.get(volumeKey())?.equals(content)).toBe(true);
			const [op] = agent.volumeRestores;
			expect(op).toMatchObject({
				volume: "data",
				mountPath: "/var/data",
				objectKey: run.objectKey,
				sizeBytes: run.sizeBytes,
			});
			expect(op?.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(op?.ageIdentity).toMatch(/^AGE-SECRET-KEY-1/);
			const trail = await h.db.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.organizationId, orgId), eq(auditLog.action, "backup.restore")));
			expect(trail.map((a) => a.metadata.phase).sort()).toEqual(["started", "succeeded"]);
			expect(trail.every((a) => a.metadata.volumeName === "data")).toBe(true);
			expect(JSON.stringify(trail)).not.toContain("AGE-SECRET-KEY");
		});

		it("needs no confirmation when the service is stopped, and treats an unreadable status as running", async () => {
			const run = await backUp();
			agent.phase = "unreadable";
			expect(await codeOf(() => owner.caller.backup.restore({ runId: run.id }))).toBe("CONFLICT");
			agent.phase = "stopped";
			agent.volumes.set(volumeKey(), Buffer.from("changed since"));
			expect(await owner.caller.backup.restore({ runId: run.id })).toMatchObject({
				status: "running",
			});
			expect((await finished(run.id))?.restoreStatus).toBe("succeeded");
			expect(agent.volumes.get(volumeKey())?.equals(content)).toBe(true);
		});

		it("reports an object that no longer matches its recorded digest as a failed restore", async () => {
			const run = await backUp();
			const file = objectFile(run.objectKey ?? "");
			const cipher = await readFile(file);
			cipher[cipher.length - 3] = (cipher[cipher.length - 3] ?? 0) ^ 0xff;
			await writeFile(file, cipher);
			agent.phase = "stopped";
			await owner.caller.backup.restore({ runId: run.id });
			const after = await finished(run.id);
			expect(after).toMatchObject({ status: "succeeded", restoreStatus: "failed" });
			expect(after?.restoreError).toMatch(/digest/);
		});

		it("refuses a backup that has no recorded digest and an unsuccessful one", async () => {
			const run = await backUp();
			await h.db.db.update(backupRun).set({ sha256: null }).where(eq(backupRun.id, run.id));
			agent.phase = "stopped";
			expect(await codeOf(() => owner.caller.backup.restore({ runId: run.id }))).toBe(
				"BAD_REQUEST",
			);
			agent.failNextRun = new AppError("RUNTIME_ERROR", "disk full");
			const failed = await owner.caller.backup.run({
				serviceId: appId,
				targetId,
				kind: "volume",
				volumeName: "data",
			});
			await finished(failed.id);
			expect(await codeOf(() => owner.caller.backup.restore({ runId: failed.id }))).toBe(
				"BAD_REQUEST",
			);
			expect(agent.volumeRestores).toHaveLength(0);
		});

		it("refuses to restore a volume the spec no longer declares, and is closed to other organizations and viewers", async () => {
			const run = await backUp();
			agent.phase = "stopped";
			expect(await codeOf(() => other.caller.backup.restore({ runId: run.id }))).toBe("NOT_FOUND");
			expect(await codeOf(() => viewer.caller.backup.restore({ runId: run.id }))).toBe("FORBIDDEN");
			await h.db.db.update(backupRun).set({ volumeName: "gone" }).where(eq(backupRun.id, run.id));
			expect(await codeOf(() => owner.caller.backup.restore({ runId: run.id }))).toBe(
				"BAD_REQUEST",
			);
			expect(agent.volumeRestores).toHaveLength(0);
		});
	});

	async function backUpAnother(): Promise<string> {
		// A completed backup row that exists while a restore is in flight (inserted directly: the API refuses new runs).
		const id = `brn_extra_${randomBytes(4).toString("hex")}`;
		const [source] = await h.db.db.select().from(backupRun).where(eq(backupRun.serviceId, appId));
		await h.db.db.insert(backupRun).values({
			id,
			organizationId: orgId,
			serviceId: appId,
			targetId,
			kind: "volume",
			volumeName: "data",
			status: "succeeded",
			trigger: "manual",
			objectKey: source?.objectKey ?? "",
			sizeBytes: source?.sizeBytes ?? 1,
			sha256: source?.sha256 ?? null,
			finishedAt: new Date(),
		});
		return id;
	}

	it("keeps the retention helper safe for an unknown schedule", async () => {
		expect(await applyRetention(runtimeOf({ deps: h.deps }), "bks_missing")).toBe(0);
	});
});
