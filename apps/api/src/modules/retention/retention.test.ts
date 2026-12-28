import { deploymentLog, enrollToken, session, verification, webhookDelivery } from "@wcws/db";
import { newId } from "@wcws/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../../test/harness";
import { fakeProviderApi } from "../../../test/integrations";
import { setOutboundFetch } from "../../safe-fetch";
import {
	closeWorld,
	createService,
	createWorld,
	type World,
	waitForDeployment,
} from "../deploy/testing";
import { pruneRetained, startRetentionScheduler } from "./index";

const DAY = 86_400_000;
const POLICY = { deploymentLogDays: 30, webhookDeliveryDays: 14 };
const ago = (days: number) => new Date(Date.now() - days * DAY);

describe("retention", () => {
	let w: World;
	let deploymentId: string;

	beforeAll(async () => {
		w = await createWorld();
		const svc = await createService(w, "web");
		({ deploymentId } = await w.owner.caller.service.deploy({ id: svc.id }));
		await waitForDeployment(w, deploymentId);
	});
	afterAll(async () => {
		await closeWorld(w);
	});

	const db = () => w.h.db.db;
	const logCount = async () =>
		(await db().select().from(deploymentLog).where(eq(deploymentLog.deploymentId, deploymentId)))
			.length;

	it("deletes deployment log lines past the retention window and keeps newer ones", async () => {
		const total = await logCount();
		expect(total).toBeGreaterThan(1);
		// Age exactly one line past the window.
		const [oldest] = await db()
			.select({ id: deploymentLog.id })
			.from(deploymentLog)
			.where(eq(deploymentLog.deploymentId, deploymentId))
			.limit(1);
		await db()
			.update(deploymentLog)
			.set({ ts: ago(31) })
			.where(eq(deploymentLog.id, oldest?.id ?? -1));
		const result = await pruneRetained(db(), POLICY);
		expect(result.deploymentLogLines).toBe(1);
		expect(await logCount()).toBe(total - 1);
		expect((await pruneRetained(db(), POLICY)).deploymentLogLines).toBe(0);
	});

	it("keeps log lines for ever when the window is 0", async () => {
		await db()
			.update(deploymentLog)
			.set({ ts: ago(400) });
		const before = await logCount();
		const result = await pruneRetained(db(), { ...POLICY, deploymentLogDays: 0 });
		expect(result.deploymentLogLines).toBe(0);
		expect(await logCount()).toBe(before);
		// With a window the same rows go, in more than one chunk's worth of statements if need be.
		expect((await pruneRetained(db(), POLICY)).deploymentLogLines).toBe(before);
		expect(await logCount()).toBe(0);
	});

	it("forgets webhook delivery ids after their window", async () => {
		setOutboundFetch(fakeProviderApi().fetcher);
		const provider = await w.owner.caller.gitProvider
			.create({ name: "retention-github", kind: "github", token: "t" })
			.finally(() => setOutboundFetch(null));
		const row = (id: string, receivedAt: Date) => ({
			id,
			organizationId: w.orgId,
			gitProviderId: provider.id,
			deliveryId: `d-${id}`,
			event: "push",
			payloadHash: "h",
			receivedAt,
		});
		await db()
			.insert(webhookDelivery)
			.values([row(newId("whd"), ago(20)), row(newId("whd"), ago(1))]);
		const result = await pruneRetained(db(), POLICY);
		expect(result.webhookDeliveries).toBe(1);
		expect(await db().select().from(webhookDelivery)).toHaveLength(1);
	});

	it("removes sessions, verification challenges and enrollment tokens a week after they expired", async () => {
		const cookie = await w.h.signIn(w.owner.email);
		expect(cookie).not.toBe("");
		const sessions = await db().select().from(session);
		expect(sessions.length).toBeGreaterThan(0);
		// Expired just now: kept for the grace period. Expired long ago: removed.
		const [fresh, ...rest] = sessions;
		await db()
			.update(session)
			.set({ expiresAt: ago(1) })
			.where(eq(session.id, fresh?.id ?? ""));
		for (const s of rest) {
			await db()
				.update(session)
				.set({ expiresAt: ago(9) })
				.where(eq(session.id, s.id));
		}
		await db()
			.insert(verification)
			.values([
				{ id: newId("ver"), identifier: "a", value: "x", expiresAt: ago(10) },
				{ id: newId("ver"), identifier: "b", value: "y", expiresAt: new Date(Date.now() + DAY) },
			]);
		await db()
			.insert(enrollToken)
			.values({
				id: newId("etk"),
				organizationId: w.orgId,
				name: "old",
				tokenHash: `hash-${newId("etk")}`,
				expiresAt: ago(12),
			});

		const result = await pruneRetained(db(), POLICY);
		expect(result.sessions).toBe(rest.length);
		expect(result.verifications).toBe(1);
		expect(result.enrollTokens).toBe(1);
		expect(await db().select().from(session)).toHaveLength(1);
		expect(await db().select().from(verification)).toHaveLength(1);
	});

	it("runs once at start and stops cleanly", async () => {
		const job = startRetentionScheduler(db(), POLICY, 3_600_000);
		await job.stop();
		await db().execute(sql`select 1`);
	});
});

describe("retention indexes", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await createHarness();
	});
	afterAll(async () => {
		await h.close();
	});

	it("has an index on every column the retention deletes filter by", async () => {
		const rows = await h.db.db.execute<{ indexdef: string }>(
			sql`select indexdef from pg_indexes where schemaname = 'public'`,
		);
		const defs = rows.map((r) => r.indexdef).join("\n");
		for (const [table, column] of [
			["deployment_log", "ts"],
			["webhook_delivery", "received_at"],
			["session", "expires_at"],
			["verification", "expires_at"],
			["metric_sample", "ts"],
			["request_log", "ts"],
			["notification_delivery", "created_at"],
		]) {
			expect(defs, `${table}.${column}`).toMatch(
				new RegExp(`ON public\\.${table} USING btree \\(${column}\\)`),
			);
		}
	});
});
