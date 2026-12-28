import { describe, expect, it } from "vitest";
import { onPlatformEvent, type PlatformEvent, publishPlatformEvent } from "./events";
import { publishBackupEvent } from "./modules/backup/events";
import { publishDeploymentEvent } from "./modules/deploy/events";

function collect(): { events: PlatformEvent[]; stop: () => void } {
	const events: PlatformEvent[] = [];
	const stop = onPlatformEvent((e) => {
		events.push(e);
	});
	return { events, stop };
}

const base = { organizationId: "org_1", serviceId: "svc_1", at: "2026-03-10T10:00:00.000Z" };

describe("platform event bus", () => {
	it("delivers to every subscriber until they unsubscribe", () => {
		const a = collect();
		const b = collect();
		const event: PlatformEvent = {
			kind: "node.online",
			organizationId: "org_1",
			nodeId: "nod_1",
			at: base.at,
		};
		publishPlatformEvent(event);
		a.stop();
		publishPlatformEvent(event);
		b.stop();
		expect(a.events).toHaveLength(1);
		expect(b.events).toHaveLength(2);
	});

	it("isolates a failing listener from the source and from other listeners", async () => {
		const stopBad = onPlatformEvent(() => {
			throw new Error("boom");
		});
		const stopAsync = onPlatformEvent(() => Promise.reject(new Error("later")));
		const ok = collect();
		expect(() =>
			publishPlatformEvent({ kind: "node.offline", organizationId: "o", nodeId: "n", at: base.at }),
		).not.toThrow();
		await Promise.resolve();
		expect(ok.events).toHaveLength(1);
		stopBad();
		stopAsync();
		ok.stop();
	});

	it("forwards only finished deployments, with the matching kind", () => {
		const c = collect();
		const send = (
			status: Parameters<typeof publishDeploymentEvent>[0]["status"],
			error: string | null = null,
		) => publishDeploymentEvent({ ...base, deploymentId: "dep_1", status, error });
		for (const status of [
			"queued",
			"building",
			"pushing",
			"scanning",
			"deploying",
			"healthcheck",
			"cancelled",
		] as const) {
			send(status);
		}
		expect(c.events).toHaveLength(0);
		send("succeeded");
		send("failed", "exit 1");
		send("rolled_back", "unhealthy");
		c.stop();
		expect(c.events.map((e) => e.kind)).toEqual([
			"deployment.succeeded",
			"deployment.failed",
			"deployment.rolled_back",
		]);
		expect(c.events[1]).toMatchObject({
			deploymentId: "dep_1",
			error: "exit 1",
			serviceId: "svc_1",
		});
	});

	it("forwards finished backups and restores but not the running state", () => {
		const c = collect();
		const send = (kind: "backup" | "restore", status: "running" | "succeeded" | "failed") =>
			publishBackupEvent({
				...base,
				kind,
				runId: "brn_1",
				status,
				error: status === "failed" ? "no space" : null,
			});
		send("backup", "running");
		send("restore", "running");
		send("backup", "succeeded");
		send("backup", "failed");
		send("restore", "succeeded");
		send("restore", "failed");
		c.stop();
		expect(c.events.map((e) => e.kind)).toEqual([
			"backup.succeeded",
			"backup.failed",
			"restore.succeeded",
			"restore.failed",
		]);
		expect(c.events[1]).toMatchObject({ runId: "brn_1", error: "no space" });
	});
});
