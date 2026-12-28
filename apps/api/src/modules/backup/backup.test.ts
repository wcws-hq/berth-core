import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	auditLog,
	backupRun,
	backupSchedule,
	backupTarget,
	instanceSecret,
	instanceSetting,
	secret,
} from "@wcws/db";
import { AppError } from "@wcws/shared";
import { Decrypter } from "age-encryption";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { subscribeBackupEvents } from "./events";
import { reapStaleRuns, STALE_RUN_MS, settleBackups } from "./runner";
import { type FakeAgentState, installFakeAgent } from "./testing";

describe("backup module", () => {
	let h: Harness;
	let hub: FakeHub;
	let agent: FakeAgentState;
	let orgId: string;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let other: Actor;
	let nodeId: string;
	let dbId: string;
	let redisId: string;
	let appId: string;
	let targetId: string;
	let plaintext: Buffer;

	const decryptWith = async (identity: string, file: string) => {
		const d = new Decrypter();
		d.addIdentity(identity);
		return Buffer.from(await d.decrypt(await readFile(file)));
	};
	const objectFile = (path: string, key: string) => join(h.dataDir, "backups", path, key);
	const finished = async (runId: string) => {
		await settleBackups();
		return (await owner.caller.backup.runs.list({ limit: 200 })).items.find((r) => r.id === runId);
	};
	const startRun = async (serviceId = dbId, target = targetId) => {
		const run = await owner.caller.backup.run({ serviceId, targetId: target });
		return { run, done: await finished(run.id) };
	};

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Backups");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		nodeId = await h.addNode(orgId);
		const otherOrg = await h.createOrg("Elsewhere");
		other = await h.addUser(otherOrg, "owner", "other");

		hub = new FakeHub().setOnline(nodeId);
		installHub(hub);
		agent = installFakeAgent(hub, h.dataDir);
		setDeployEngine(new RecordingEngine(h.db.db));

		const project = await owner.caller.project.create({ name: "Storefront" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		dbId = (
			await owner.caller.database.create({
				environmentId: env.id,
				nodeId,
				engine: "postgres",
				name: "orders",
			})
		).id;
		redisId = (
			await owner.caller.database.create({
				environmentId: env.id,
				nodeId,
				engine: "redis",
				name: "cache",
			})
		).id;
		appId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(nodeId),
			})
		).id;
		targetId = (
			await owner.caller.backup.destination.create({
				kind: "local",
				name: "nightly",
				path: "nightly",
			})
		).id;
		plaintext = randomBytes(200_000);
		agent.dumps.set(dbId, plaintext);
	});
	afterAll(async () => {
		await settleBackups();
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});

	describe("destinations", () => {
		const s3 = {
			kind: "s3",
			name: "offsite",
			endpoint: "https://minio.example.com",
			region: "eu-west-1",
			bucket: "wcws-backups",
			prefix: "prod",
			forcePathStyle: true,
			accessKeyId: "AKIA-ACCESS-KEY-ID",
			secretAccessKey: "super-secret-access-key-value",
		} as const;

		it("stores credentials as envelopes and never returns them", async () => {
			const created = await owner.caller.backup.destination.create(s3);
			expect(created).toMatchObject({
				kind: "s3",
				config: {
					endpoint: "https://minio.example.com",
					region: "eu-west-1",
					bucket: "wcws-backups",
					prefix: "prod",
					forcePathStyle: "true",
				},
			});
			const [row] = await h.db.db
				.select()
				.from(backupTarget)
				.where(eq(backupTarget.id, created.id));
			expect(row?.accessKey.startsWith("wenv1.")).toBe(true);
			expect(row?.secretKey.startsWith("wenv1.")).toBe(true);
			expect(
				h.deps.keyring.decrypt(row?.accessKey as never, `backup_target.access_key:${created.id}`),
			).toBe(s3.accessKeyId);
			expect(
				h.deps.keyring.decrypt(row?.secretKey as never, `backup_target.secret_key:${created.id}`),
			).toBe(s3.secretAccessKey);

			const everything = JSON.stringify([
				created,
				await owner.caller.backup.destination.list({}),
				await h.db.db.select().from(auditLog),
				row,
			]);
			expect(everything).not.toContain(s3.secretAccessKey);
			expect(everything).not.toContain(s3.accessKeyId);

			const local = await h.db.db.select().from(backupTarget).where(eq(backupTarget.id, targetId));
			expect(local[0]?.accessKey.startsWith("wenv1.")).toBe(true);
			expect(
				h.deps.keyring.decrypt(
					local[0]?.accessKey as never,
					`backup_target.access_key:${targetId}`,
				),
			).toBe("");
		});

		it("lists destinations newest first with pagination", async () => {
			const all = await owner.caller.backup.destination.list({ limit: 200 });
			expect(all.items.map((d) => d.name)).toEqual(["offsite", "nightly"]);
			const first = await owner.caller.backup.destination.list({ limit: 1 });
			expect(first.items.map((d) => d.name)).toEqual(["offsite"]);
			const second = await owner.caller.backup.destination.list({
				limit: 1,
				cursor: first.nextCursor ?? "",
			});
			expect(second.items.map((d) => d.name)).toEqual(["nightly"]);
			expect(second.nextCursor).toBeNull();
		});

		it("refuses endpoints that could only reach instance metadata or smuggle other URLs", async () => {
			const bad = [
				"http://169.254.169.254",
				"https://169.254.170.2",
				"https://metadata.google.internal",
				"http://[fe80::1]:9000",
				"http://[fd00:ec2::254]",
				"http://[::ffff:169.254.169.254]",
				"http://0.0.0.0:9000",
				"http://224.0.0.1",
				"https://user:pass@minio.example.com",
				"https://minio.example.com/some/path",
				"https://minio.example.com/?x=1",
				"ftp://minio.example.com",
				"not a url",
			];
			for (const endpoint of bad) {
				expect(
					await codeOf(() =>
						owner.caller.backup.destination.create({
							...s3,
							name: `ssrf-${bad.indexOf(endpoint)}`,
							endpoint,
						}),
					),
					endpoint,
				).toBe("BAD_REQUEST");
			}
			for (const endpoint of [
				"http://127.0.0.1:9000",
				"https://minio.example.com",
				"http://10.0.0.5:9000",
				"http://[::1]:9000",
			]) {
				const created = await owner.caller.backup.destination.create({
					...s3,
					name: `ok-${endpoint.length}-${endpoint.slice(-5)}`,
					endpoint,
				});
				await owner.caller.backup.destination.delete({ id: created.id });
			}
		});

		it("normalises the endpoint to its origin and validates local paths", async () => {
			const created = await owner.caller.backup.destination.create({
				...s3,
				name: "normalised",
				endpoint: "HTTPS://MinIO.Example.com:443/",
			});
			expect(created.config.endpoint).toBe("https://minio.example.com");
			await owner.caller.backup.destination.delete({ id: created.id });
			for (const path of ["../x", "/abs", "a//b", "a/./b", "a/../b", "", "a b", ".hidden"]) {
				expect(
					await codeOf(() =>
						owner.caller.backup.destination.create({ kind: "local", name: "bad-path", path }),
					),
					path,
				).toBe("BAD_REQUEST");
			}
		});

		it("updates settings and rotates credentials; kinds do not cross", async () => {
			const created = await owner.caller.backup.destination.create({ ...s3, name: "rotating" });
			const [before] = await h.db.db
				.select()
				.from(backupTarget)
				.where(eq(backupTarget.id, created.id));
			const updated = await owner.caller.backup.destination.update({
				id: created.id,
				name: "rotated",
				bucket: "other-bucket",
				secretAccessKey: "a-brand-new-secret",
				endpoint: null,
			});
			expect(updated.name).toBe("rotated");
			expect(updated.config.bucket).toBe("other-bucket");
			expect(updated.config.endpoint).toBeUndefined();
			const [after] = await h.db.db
				.select()
				.from(backupTarget)
				.where(eq(backupTarget.id, created.id));
			expect(after?.secretKey).not.toBe(before?.secretKey);
			expect(after?.accessKey).toBe(before?.accessKey);
			expect(
				h.deps.keyring.decrypt(after?.secretKey as never, `backup_target.secret_key:${created.id}`),
			).toBe("a-brand-new-secret");
			const trail = await owner.caller.audit.list({
				action: "backup.update",
				resourceId: created.id,
			});
			expect(trail.items[0]?.metadata).toMatchObject({
				what: "destination",
				rotatedCredentials: true,
			});
			expect(JSON.stringify(trail.items)).not.toContain("a-brand-new-secret");

			expect(
				await codeOf(() =>
					owner.caller.backup.destination.update({ id: targetId, bucket: "nope" }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.backup.destination.update({ id: created.id, path: "nope" }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.backup.destination.update({
						id: created.id,
						endpoint: "http://169.254.169.254",
					}),
				),
			).toBe("BAD_REQUEST");
			await owner.caller.backup.destination.delete({ id: created.id });
		});

		it("rejects duplicate names", async () => {
			expect(
				await codeOf(() =>
					owner.caller.backup.destination.create({ kind: "local", name: "nightly", path: "other" }),
				),
			).toBe("CONFLICT");
		});

		it("tests a destination through a node: write, read back, delete", async () => {
			const ok = await owner.caller.backup.destination.test({ id: targetId });
			expect(ok).toMatchObject({ ok: true, nodeId, latencyMs: 1 });
			expect(hub.callsOf("backup.probe").at(-1)?.op).toMatchObject({
				destination: { type: "local", path: "nightly" },
			});

			hub.handle("backup.probe", async () => {
				throw new AppError("RUNTIME_ERROR", "AccessDenied: the bucket policy forbids PutObject");
			});
			try {
				const denied = await owner.caller.backup.destination.test({ id: targetId, nodeId });
				expect(denied).toMatchObject({ ok: false, latencyMs: null });
				expect(denied.message).toContain("AccessDenied");
			} finally {
				agent = installFakeAgent(hub, h.dataDir);
				agent.dumps.set(dbId, plaintext);
			}

			hub.setOnline(nodeId, false);
			try {
				expect(await codeOf(() => owner.caller.backup.destination.test({ id: targetId }))).toBe(
					"SERVICE_UNAVAILABLE",
				);
				expect(
					await codeOf(() => owner.caller.backup.destination.test({ id: targetId, nodeId })),
				).toBe("SERVICE_UNAVAILABLE");
			} finally {
				hub.setOnline(nodeId);
			}
			expect(
				await codeOf(() =>
					owner.caller.backup.destination.test({ id: targetId, nodeId: "nod_nonexistent" }),
				),
			).toBe("NOT_FOUND");
			const trail = await owner.caller.audit.list({ action: "backup.update", limit: 50 });
			expect(
				trail.items.some((a) => a.metadata.what === "destination.test" && a.metadata.ok === true),
			).toBe(true);
		});

		it("refuses to delete a destination that is still in use", async () => {
			const used = await owner.caller.backup.destination.create({
				kind: "local",
				name: "in-use",
				path: "in-use",
			});
			await owner.caller.backup.schedule.upsert({
				serviceId: dbId,
				targetId: used.id,
				cron: "0 3 * * *",
			});
			expect(await codeOf(() => owner.caller.backup.destination.delete({ id: used.id }))).toBe(
				"CONFLICT",
			);
			const schedule = (await owner.caller.backup.schedule.list({ serviceId: dbId })).items.find(
				(s) => s.targetId === used.id,
			);
			await owner.caller.backup.schedule.delete({ id: schedule?.id ?? "" });
			await h.db.db.insert(backupRun).values({
				id: "brn_inuse00000000000000",
				organizationId: orgId,
				serviceId: dbId,
				targetId: used.id,
				status: "succeeded",
				objectKey: "x/y.dump.age",
			});
			expect(await codeOf(() => owner.caller.backup.destination.delete({ id: used.id }))).toBe(
				"CONFLICT",
			);
			expect(
				await codeOf(() => owner.caller.backup.destination.delete({ id: used.id, force: true })),
			).toBe("OK");
			const [orphan] = await h.db.db
				.select()
				.from(backupRun)
				.where(eq(backupRun.id, "brn_inuse00000000000000"));
			expect(orphan?.targetId).toBeNull();
			await h.db.db.delete(backupRun).where(eq(backupRun.id, "brn_inuse00000000000000"));
		});
	});

	describe("schedules", () => {
		it("validates cron expressions, frequency and retention", async () => {
			const base = { serviceId: dbId, targetId };
			const bad = [
				"",
				"nonsense",
				"* * * * * *",
				"*/1 * * * *",
				"* * * * *",
				"0 0 0 0 0",
				"0 0 31 2 *",
				"0 25 * * *",
			];
			for (const cron of bad) {
				expect(
					await codeOf(() => owner.caller.backup.schedule.upsert({ ...base, cron })),
					cron,
				).toBe("BAD_REQUEST");
			}
			for (const retention of [
				{ retentionCount: 0 },
				{ retentionCount: 366 },
				{ retentionDays: 0 },
				{ retentionDays: 4000 },
			]) {
				expect(
					await codeOf(() =>
						owner.caller.backup.schedule.upsert({ ...base, cron: "0 3 * * *", ...retention }),
					),
				).toBe("BAD_REQUEST");
			}
			for (const cron of ["0 3 * * *", "*/5 * * * *", "@daily", "30 2 * * 1-5"]) {
				expect(
					await codeOf(() => owner.caller.backup.schedule.upsert({ ...base, cron })),
					cron,
				).toBe("OK");
			}
		});

		it("upserts one schedule per database and destination and computes the next run", async () => {
			const first = await owner.caller.backup.schedule.upsert({
				serviceId: dbId,
				targetId,
				cron: "15 4 * * *",
				retentionCount: 5,
				retentionDays: 30,
			});
			expect(first).toMatchObject({
				serviceName: "orders",
				targetName: "nightly",
				cron: "15 4 * * *",
				retentionCount: 5,
				retentionDays: 30,
				enabled: true,
				lastRunAt: null,
			});
			expect(first.nextRunAt).not.toBeNull();
			const next = new Date(first.nextRunAt ?? "");
			expect(next.getUTCHours()).toBe(4);
			expect(next.getUTCMinutes()).toBe(15);
			expect(next.getTime()).toBeGreaterThan(Date.now());

			const again = await owner.caller.backup.schedule.upsert({
				serviceId: dbId,
				targetId,
				cron: "45 1 * * *",
				enabled: false,
			});
			expect(again.id).toBe(first.id);
			expect(again).toMatchObject({
				cron: "45 1 * * *",
				enabled: false,
				nextRunAt: null,
				retentionCount: 7,
				retentionDays: null,
			});
			const rows = await h.db.db
				.select()
				.from(backupSchedule)
				.where(and(eq(backupSchedule.serviceId, dbId), eq(backupSchedule.targetId, targetId)));
			expect(rows).toHaveLength(1);

			const trail = await owner.caller.audit.list({ resourceId: dbId, limit: 100 });
			const actions = trail.items
				.filter((a) => a.metadata.what === "schedule" && a.metadata.scheduleId === first.id)
				.map((a) => a.action);
			expect(actions).toContain("backup.create");
			expect(actions).toContain("backup.update");
		});

		it("serialises concurrent upserts into one schedule", async () => {
			const target = (
				await owner.caller.backup.destination.create({
					kind: "local",
					name: "raced",
					path: "raced",
				})
			).id;
			await Promise.all(
				[1, 2, 3, 4].map((n) =>
					owner.caller.backup.schedule.upsert({
						serviceId: dbId,
						targetId: target,
						cron: `${n * 5} 2 * * *`,
					}),
				),
			);
			expect(
				await h.db.db.select().from(backupSchedule).where(eq(backupSchedule.targetId, target)),
			).toHaveLength(1);
		});

		it("only schedules real databases that can be dumped, to destinations of the organization", async () => {
			const cron = "0 3 * * *";
			expect(
				await codeOf(() =>
					owner.caller.backup.schedule.upsert({ serviceId: redisId, targetId, cron }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.backup.schedule.upsert({ serviceId: appId, targetId, cron }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.backup.schedule.upsert({
						serviceId: dbId,
						targetId: "bkp_nonexistent",
						cron,
					}),
				),
			).toBe("NOT_FOUND");
			expect(
				await codeOf(() =>
					owner.caller.backup.schedule.upsert({ serviceId: "svc_nonexistent", targetId, cron }),
				),
			).toBe("NOT_FOUND");
		});

		it("lists with a service filter and deletes", async () => {
			const all = await owner.caller.backup.schedule.list({ limit: 200 });
			expect(all.items.length).toBeGreaterThanOrEqual(2);
			expect((await owner.caller.backup.schedule.list({ serviceId: appId })).items).toEqual([]);
			const doomed = all.items.find((s) => s.targetName === "raced");
			await owner.caller.backup.schedule.delete({ id: doomed?.id ?? "" });
			expect(
				(await owner.caller.backup.schedule.list({ limit: 200 })).items.some(
					(s) => s.id === doomed?.id,
				),
			).toBe(false);
			expect(
				await codeOf(() => owner.caller.backup.schedule.delete({ id: doomed?.id ?? "" })),
			).toBe("NOT_FOUND");
		});
	});

	describe("backup and restore", () => {
		let backup: { runId: string; objectKey: string };

		it("generates the organization key on first use and stores the identity as an envelope", async () => {
			expect(await owner.caller.backup.key.get()).toEqual({
				exists: false,
				recipient: null,
				createdAt: null,
			});
			expect(
				await h.db.db
					.select()
					.from(instanceSecret)
					.where(like(instanceSecret.name, "backup.age_identity:%")),
			).toHaveLength(0);

			const { run, done } = await startRun();
			expect(run.status).toBe("running");
			expect(done?.status).toBe("succeeded");

			const key = await owner.caller.backup.key.get();
			expect(key.exists).toBe(true);
			expect(key.recipient).toMatch(/^age1/);
			expect(JSON.stringify(key)).not.toContain("AGE-SECRET-KEY");

			const name = `backup.age_identity:${orgId}`;
			const [row] = await h.db.db
				.select()
				.from(instanceSecret)
				.where(eq(instanceSecret.name, name));
			expect(row?.value.startsWith("wenv1.")).toBe(true);
			expect(h.deps.keyring.decrypt(row?.value as never, `instance_secret.value:${name}`)).toMatch(
				/^AGE-SECRET-KEY-1/,
			);
			expect(row?.value).not.toContain("AGE-SECRET-KEY");
			const [recipientRow] = await h.db.db
				.select()
				.from(instanceSetting)
				.where(
					and(
						eq(instanceSetting.organizationId, orgId),
						eq(instanceSetting.key, "backup.age_recipient"),
					),
				);
			expect(recipientRow?.value).toEqual({ recipient: key.recipient });
		});

		it("runs a backup on the database's node: really encrypted, recorded and audited", async () => {
			const { run, done } = await startRun();
			expect(run).toMatchObject({
				serviceName: "orders",
				targetName: "nightly",
				trigger: "manual",
				status: "running",
			});
			expect(done).toMatchObject({ status: "succeeded", error: null });
			expect(done?.objectKey).toMatch(new RegExp(`/orders/.*-${run.id}\\.dump\\.age$`));
			expect(done?.sizeBytes).toBeGreaterThan(plaintext.length);
			expect(done?.finishedAt).not.toBeNull();
			backup = { runId: run.id, objectKey: done?.objectKey ?? "" };

			const op = agent.runs.find((r) => r.backupRunId === run.id);
			expect(op).toMatchObject({
				db: { engine: "postgres", databaseName: "orders", username: "app" },
				destination: { type: "local", path: "nightly" },
				ref: { workloadId: dbId, name: "orders", environmentSlug: expect.any(String) },
			});
			expect(op?.ageRecipient).toBe((await owner.caller.backup.key.get()).recipient);
			const [secretRow] = await h.db.db
				.select()
				.from(secret)
				.where(eq(secret.name, "orders-password"));
			expect(op?.db.password).toBe(
				h.deps.keyring.decrypt(secretRow?.value as never, `secret.value:${secretRow?.id}`),
			);

			const file = objectFile("nightly", backup.objectKey);
			const cipher = await readFile(file);
			expect(cipher.length).toBe(done?.sizeBytes);
			expect(cipher.includes(plaintext.subarray(5_000, 5_100))).toBe(false);
			const { identity } = await admin.caller.backup.key.reveal();
			expect((await decryptWith(identity, file)).equals(plaintext)).toBe(true);

			const trail = await owner.caller.audit.list({ action: "backup.run", resourceId: dbId });
			expect(
				trail.items.some((a) => a.metadata.runId === run.id && a.metadata.trigger === "manual"),
			).toBe(true);
		});

		it("lists runs newest first with filters and pagination", async () => {
			const all = await owner.caller.backup.runs.list({ limit: 200 });
			expect(all.items.length).toBeGreaterThanOrEqual(2);
			const times = all.items.map((r) => r.startedAt);
			expect(times).toEqual([...times].sort().reverse());
			const one = await owner.caller.backup.runs.list({ limit: 1 });
			expect(one.nextCursor).not.toBeNull();
			const rest = await owner.caller.backup.runs.list({ limit: 1, cursor: one.nextCursor ?? "" });
			expect(rest.items[0]?.id).not.toBe(one.items[0]?.id);
			expect((await owner.caller.backup.runs.list({ serviceId: appId })).items).toEqual([]);
			expect(
				(await owner.caller.backup.runs.list({ status: "failed" })).items.every(
					(r) => r.status === "failed",
				),
			).toBe(true);
			expect(
				(await owner.caller.backup.runs.list({ targetId, limit: 200 })).items.every(
					(r) => r.targetId === targetId,
				),
			).toBe(true);
		});

		it("streams backup progress over the events subscription", async () => {
			const stream = await owner.caller.backup.events({ serviceId: dbId });
			const seen: string[] = [];
			const reader = (async () => {
				for await (const event of stream) {
					seen.push(`${event.kind}:${event.status}`);
					if (event.status !== "running") break;
				}
			})();
			const { done } = await startRun();
			await reader;
			expect(done?.status).toBe("succeeded");
			expect(seen).toEqual(["backup:running", "backup:succeeded"]);
		});

		it("records a failed run with the node's scrubbed error", async () => {
			agent.failNextRun = new AppError(
				"RUNTIME_ERROR",
				"pg_dump exited with code 1: connection refused",
			);
			const { done } = await startRun();
			expect(done).toMatchObject({ status: "failed", objectKey: null, sizeBytes: null });
			expect(done?.error).toContain("pg_dump exited with code 1");
			expect(done?.finishedAt).not.toBeNull();
		});

		it("fails fast when the node is offline and does not leave a run behind", async () => {
			hub.setOnline(nodeId, false);
			const before = (await owner.caller.backup.runs.list({ limit: 200 })).items.length;
			try {
				expect(await codeOf(() => owner.caller.backup.run({ serviceId: dbId, targetId }))).toBe(
					"SERVICE_UNAVAILABLE",
				);
			} finally {
				hub.setOnline(nodeId);
			}
			expect((await owner.caller.backup.runs.list({ limit: 200 })).items.length).toBe(before);
		});

		it("refuses a second backup while one is running, and unsupported or foreign targets", async () => {
			await h.db.db.insert(backupRun).values({
				id: "brn_running0000000000",
				organizationId: orgId,
				serviceId: dbId,
				targetId,
				status: "running",
			});
			try {
				expect(await codeOf(() => owner.caller.backup.run({ serviceId: dbId, targetId }))).toBe(
					"CONFLICT",
				);
			} finally {
				await h.db.db.delete(backupRun).where(eq(backupRun.id, "brn_running0000000000"));
			}
			expect(await codeOf(() => owner.caller.backup.run({ serviceId: redisId, targetId }))).toBe(
				"BAD_REQUEST",
			);
			expect(await codeOf(() => owner.caller.backup.run({ serviceId: appId, targetId }))).toBe(
				"BAD_REQUEST",
			);
			expect(
				await codeOf(() =>
					owner.caller.backup.run({ serviceId: dbId, targetId: "bkp_nonexistent" }),
				),
			).toBe("NOT_FOUND");
		});

		it("answers at once, runs the restore in the background and records the outcome on the run", async () => {
			expect(await codeOf(() => owner.caller.backup.restore({ runId: backup.runId }))).toBe(
				"CONFLICT",
			);
			expect(
				await codeOf(() =>
					owner.caller.backup.restore({ runId: backup.runId, confirm: "wrong-name" }),
				),
			).toBe("CONFLICT");
			expect(agent.restores).toHaveLength(0);

			const events: Array<{ kind: string; status: string; runId: string }> = [];
			const stop = new AbortController();
			const watching = (async () => {
				for await (const e of subscribeBackupEvents(
					(x) => x.organizationId === orgId,
					stop.signal,
				)) {
					events.push({ kind: e.kind, status: e.status, runId: e.runId });
				}
			})();
			const gate = Promise.withResolvers<void>();
			agent.holdRestore = gate.promise;
			try {
				const result = await owner.caller.backup.restore({
					runId: backup.runId,
					confirm: "orders",
				});
				// The request is over while the node is still busy.
				expect(result).toMatchObject({
					ok: true,
					runId: backup.runId,
					serviceId: dbId,
					status: "running",
				});
				const during = (await owner.caller.backup.runs.list({ limit: 200 })).items.find(
					(r) => r.id === backup.runId,
				);
				expect(during).toMatchObject({ status: "succeeded", restoreStatus: "running" });
				expect(during?.restoreStartedAt).not.toBeNull();
				expect(during?.restoreFinishedAt).toBeNull();
				let trail = await owner.caller.audit.list({ action: "backup.restore", limit: 50 });
				expect(trail.items.map((a) => a.metadata.phase)).toEqual(["started"]);

				// Nothing else may touch the database while it is being restored.
				expect(
					await codeOf(() =>
						owner.caller.backup.restore({ runId: backup.runId, confirm: "orders" }),
					),
				).toBe("CONFLICT");
				expect(await codeOf(() => owner.caller.backup.run({ serviceId: dbId, targetId }))).toBe(
					"CONFLICT",
				);
				expect(events).toEqual([{ kind: "restore", status: "running", runId: backup.runId }]);

				gate.resolve();
				const after = await finished(backup.runId);
				expect(after).toMatchObject({
					status: "succeeded",
					restoreStatus: "succeeded",
					restoreError: null,
				});
				expect(after?.restoreFinishedAt).not.toBeNull();
				trail = await owner.caller.audit.list({ action: "backup.restore", limit: 50 });
				expect(trail.items.map((a) => a.metadata.phase).sort()).toEqual(["started", "succeeded"]);
				expect(JSON.stringify(trail.items)).not.toContain("AGE-SECRET-KEY");
			} finally {
				gate.resolve();
				agent.holdRestore = null;
				stop.abort();
				await watching;
			}
			expect(events.map((e) => `${e.kind}:${e.status}`)).toEqual([
				"restore:running",
				"restore:succeeded",
			]);
			expect(agent.restored.get(dbId)?.equals(plaintext)).toBe(true);
			const op = agent.restores[0];
			expect(op).toMatchObject({
				objectKey: backup.objectKey,
				source: { type: "local", path: "nightly" },
				db: { engine: "postgres", databaseName: "orders" },
			});
			expect(op?.ageIdentity).toMatch(/^AGE-SECRET-KEY-1/);
		});

		it("requires the database to be running and treats an unreadable status as running", async () => {
			agent.phase = "stopped";
			try {
				expect(
					await codeOf(() =>
						owner.caller.backup.restore({ runId: backup.runId, confirm: "orders" }),
					),
				).toBe("CONFLICT");
			} finally {
				agent.phase = "running";
			}
			agent.phase = "unreadable";
			try {
				expect(await codeOf(() => owner.caller.backup.restore({ runId: backup.runId }))).toBe(
					"CONFLICT",
				);
				expect(
					await codeOf(() =>
						owner.caller.backup.restore({ runId: backup.runId, confirm: "orders" }),
					),
				).toBe("OK");
				await settleBackups();
			} finally {
				agent.phase = "running";
			}
			hub.setOnline(nodeId, false);
			try {
				expect(
					await codeOf(() =>
						owner.caller.backup.restore({ runId: backup.runId, confirm: "orders" }),
					),
				).toBe("SERVICE_UNAVAILABLE");
			} finally {
				hub.setOnline(nodeId);
			}
		});

		it("only restores successful backups and reports a damaged object on the run, audited as failed", async () => {
			const failed = (await owner.caller.backup.runs.list({ status: "failed", limit: 1 })).items[0];
			expect(
				await codeOf(() =>
					owner.caller.backup.restore({ runId: failed?.id ?? "", confirm: "orders" }),
				),
			).toBe("BAD_REQUEST");

			const good = await startRun();
			const file = objectFile("nightly", good.done?.objectKey ?? "");
			await writeFile(file, randomBytes(512));
			// The request is accepted at once; the node finds the damage later and the run records it.
			const accepted = await owner.caller.backup.restore({ runId: good.run.id, confirm: "orders" });
			expect(accepted.status).toBe("running");
			const row = await finished(good.run.id);
			expect(row).toMatchObject({ status: "succeeded", restoreStatus: "failed" });
			expect(row?.restoreError).toContain("could not be decrypted");
			expect(row?.restoreFinishedAt).not.toBeNull();
			const trail = await owner.caller.audit.list({ action: "backup.restore", limit: 50 });
			expect(
				trail.items.some((a) => a.metadata.runId === good.run.id && a.metadata.phase === "failed"),
			).toBe(true);
		});

		it("does not trust an object key outside the database's own path: not stored, not restored, not deleted", async () => {
			const foreign = "other-org/other-project/other-env/other-db/20260101T000000Z-brn_x.dump.age";
			agent.reportObjectKey = foreign;
			const lying = await startRun().finally(() => {
				agent.reportObjectKey = null;
			});
			expect(lying.done).toMatchObject({ status: "failed", objectKey: null });
			expect(lying.done?.error).toContain("own path");

			// A row that already holds a foreign key (older data, tampering) is refused by restore and delete.
			const good = await startRun();
			await h.db.db
				.update(backupRun)
				.set({ objectKey: foreign })
				.where(eq(backupRun.id, good.run.id));
			const restores = agent.restores.length;
			const deletes = hub.callsOf("backup.delete").length;
			expect(
				await codeOf(() => owner.caller.backup.restore({ runId: good.run.id, confirm: "orders" })),
			).toBe("BAD_GATEWAY");
			expect(await codeOf(() => owner.caller.backup.delete({ runId: good.run.id }))).toBe(
				"BAD_GATEWAY",
			);
			expect(agent.restores).toHaveLength(restores);
			expect(hub.callsOf("backup.delete")).toHaveLength(deletes);
			await h.db.db
				.update(backupRun)
				.set({ objectKey: good.done?.objectKey ?? null })
				.where(eq(backupRun.id, good.run.id));
		});

		it("fails a restore that can no longer be alive, so the database is not locked forever", async () => {
			const { run } = await startRun();
			await h.db.db
				.update(backupRun)
				.set({
					restoreStatus: "running",
					restoreStartedAt: new Date(Date.now() - STALE_RUN_MS - 60_000),
				})
				.where(eq(backupRun.id, run.id));
			expect(await reapStaleRuns(h.db.db)).toBeGreaterThanOrEqual(1);
			const row = (await owner.caller.backup.runs.list({ limit: 200 })).items.find(
				(r) => r.id === run.id,
			);
			expect(row).toMatchObject({ status: "succeeded", restoreStatus: "failed" });
			expect(row?.restoreError).toContain("Interrupted");
		});

		it("deletes a backup: the stored object first, then the row", async () => {
			const { run, done } = await startRun();
			const file = objectFile("nightly", done?.objectKey ?? "");
			expect((await readFile(file)).length).toBeGreaterThan(0);

			agent.failNextDelete = new AppError("RUNTIME_ERROR", "disk unavailable");
			expect(await codeOf(() => owner.caller.backup.delete({ runId: run.id }))).toBe("BAD_GATEWAY");
			expect((await finished(run.id))?.status).toBe("succeeded");

			agent.failNextDelete = new AppError("RUNTIME_ERROR", "disk unavailable");
			const forced = await owner.caller.backup.delete({ runId: run.id, force: true });
			expect(forced).toMatchObject({ objectRemoved: null, objectError: "disk unavailable" });
			expect(await finished(run.id)).toBeUndefined();

			const second = await startRun();
			const secondFile = objectFile("nightly", second.done?.objectKey ?? "");
			const result = await owner.caller.backup.delete({ runId: second.run.id });
			expect(result).toMatchObject({ ok: true, objectRemoved: true });
			await expect(readFile(secondFile)).rejects.toThrow();
			expect(await finished(second.run.id)).toBeUndefined();
			const trail = await owner.caller.audit.list({ action: "backup.delete", limit: 50 });
			expect(
				trail.items.some((a) => a.metadata.what === "backup" && a.metadata.runId === second.run.id),
			).toBe(true);
		});

		it("refuses to delete a backup that is still running", async () => {
			await h.db.db.insert(backupRun).values({
				id: "brn_busy00000000000000",
				organizationId: orgId,
				serviceId: dbId,
				targetId,
				status: "running",
			});
			try {
				expect(
					await codeOf(() => owner.caller.backup.delete({ runId: "brn_busy00000000000000" })),
				).toBe("CONFLICT");
			} finally {
				await h.db.db.delete(backupRun).where(eq(backupRun.id, "brn_busy00000000000000"));
			}
		});

		it("gives every organization its own key pair", async () => {
			const otherNode = await h.addNode(other.orgId);
			hub.setOnline(otherNode);
			const project = await other.caller.project.create({ name: "Theirs" });
			const env = await other.caller.environment.create({ projectId: project.id, name: "Prod" });
			const theirDb = await other.caller.database.create({
				environmentId: env.id,
				nodeId: otherNode,
				engine: "postgres",
				name: "ledger",
			});
			const theirTarget = await other.caller.backup.destination.create({
				kind: "local",
				name: "theirs",
				path: "theirs",
			});
			const run = await other.caller.backup.run({
				serviceId: theirDb.id,
				targetId: theirTarget.id,
			});
			await settleBackups();
			const mine = await owner.caller.backup.key.get();
			const theirs = await other.caller.backup.key.get();
			expect(theirs.recipient).toMatch(/^age1/);
			expect(theirs.recipient).not.toBe(mine.recipient);
			expect(agent.runs.find((r) => r.backupRunId === run.id)?.ageRecipient).toBe(theirs.recipient);
			const names = (
				await h.db.db
					.select()
					.from(instanceSecret)
					.where(like(instanceSecret.name, "backup.age_identity:%"))
			).map((r) => r.name);
			expect(names.sort()).toEqual(
				[`backup.age_identity:${orgId}`, `backup.age_identity:${other.orgId}`].sort(),
			);
		});
	});

	describe("key export", () => {
		it("reveals the private key only to holders of secret:reveal, audited", async () => {
			expect(await codeOf(() => developer.caller.backup.key.reveal())).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.backup.key.reveal())).toBe("FORBIDDEN");
			const revealed = await admin.caller.backup.key.reveal();
			expect(revealed.identity).toMatch(/^AGE-SECRET-KEY-1/);
			expect(revealed.recipient).toBe((await owner.caller.backup.key.get()).recipient);
			const trail = await owner.caller.audit.list({ action: "secret.reveal", limit: 50 });
			const entry = trail.items.find((a) => a.resourceType === "backup_key");
			expect(entry).toBeDefined();
			expect(JSON.stringify(entry)).not.toContain("AGE-SECRET-KEY");
		});

		it("has nothing to reveal before the first backup", async () => {
			const empty = await h.addUser(await h.createOrg("Empty"), "owner", "empty");
			expect(await codeOf(() => empty.caller.backup.key.reveal())).toBe("NOT_FOUND");
			expect(await empty.caller.backup.key.get()).toEqual({
				exists: false,
				recipient: null,
				createdAt: null,
			});
		});
	});

	describe("permissions and isolation", () => {
		it("enforces the backup permission matrix", async () => {
			const spec = { kind: "local", name: "matrix", path: "matrix" } as const;
			expect(await codeOf(() => viewer.caller.backup.destination.list({}))).toBe("OK");
			expect(await codeOf(() => viewer.caller.backup.runs.list({}))).toBe("OK");
			expect(await codeOf(() => viewer.caller.backup.destination.create(spec))).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.backup.run({ serviceId: dbId, targetId }))).toBe(
				"FORBIDDEN",
			);
			expect(
				await codeOf(() =>
					viewer.caller.backup.schedule.upsert({ serviceId: dbId, targetId, cron: "0 3 * * *" }),
				),
			).toBe("FORBIDDEN");

			// A developer can create, update and run, but not restore or delete.
			const created = await developer.caller.backup.destination.create(spec);
			expect(
				await codeOf(() =>
					developer.caller.backup.destination.update({ id: created.id, name: "matrix-2" }),
				),
			).toBe("OK");
			expect(await codeOf(() => developer.caller.backup.run({ serviceId: dbId, targetId }))).toBe(
				"OK",
			);
			await settleBackups();
			const run = (await owner.caller.backup.runs.list({ status: "succeeded", limit: 1 })).items[0];
			expect(
				await codeOf(() =>
					developer.caller.backup.restore({ runId: run?.id ?? "", confirm: "orders" }),
				),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => developer.caller.backup.delete({ runId: run?.id ?? "" }))).toBe(
				"FORBIDDEN",
			);
			expect(
				await codeOf(() => developer.caller.backup.destination.delete({ id: created.id })),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => developer.caller.backup.schedule.delete({ id: "bks_x" }))).toBe(
				"FORBIDDEN",
			);
			expect(await codeOf(() => admin.caller.backup.destination.delete({ id: created.id }))).toBe(
				"OK",
			);
		});

		it("keeps another organization out of every procedure", async () => {
			const run = (await owner.caller.backup.runs.list({ status: "succeeded", limit: 1 })).items[0];
			const schedule = (await owner.caller.backup.schedule.list({ limit: 1 })).items[0];
			const theirTarget = (await other.caller.backup.destination.list({ limit: 200 })).items[0];
			expect(
				(await other.caller.backup.runs.list({ limit: 200 })).items.every(
					(r) => r.serviceName !== "orders",
				),
			).toBe(true);
			expect((await other.caller.backup.schedule.list({ limit: 200 })).items).toEqual([]);
			expect(
				(await other.caller.backup.destination.list({ limit: 200 })).items.map((d) => d.name),
			).toEqual(["theirs"]);
			expect(
				await codeOf(() =>
					other.caller.backup.run({ serviceId: dbId, targetId: theirTarget?.id ?? "" }),
				),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => other.caller.backup.run({ serviceId: dbId, targetId }))).toBe(
				"NOT_FOUND",
			);
			expect(
				await codeOf(() =>
					other.caller.backup.restore({ runId: run?.id ?? "", confirm: "orders" }),
				),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => other.caller.backup.delete({ runId: run?.id ?? "" }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => other.caller.backup.destination.test({ id: targetId }))).toBe(
				"NOT_FOUND",
			);
			expect(
				await codeOf(() =>
					other.caller.backup.destination.update({ id: targetId, name: "hijack" }),
				),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => other.caller.backup.destination.delete({ id: targetId }))).toBe(
				"NOT_FOUND",
			);
			expect(
				await codeOf(() => other.caller.backup.schedule.delete({ id: schedule?.id ?? "" })),
			).toBe("NOT_FOUND");
			expect(
				await codeOf(() =>
					other.caller.backup.schedule.upsert({
						serviceId: dbId,
						targetId: theirTarget?.id ?? "",
						cron: "0 3 * * *",
					}),
				),
			).toBe("NOT_FOUND");
		});
	});
});
