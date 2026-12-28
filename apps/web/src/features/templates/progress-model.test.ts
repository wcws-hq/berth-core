import { describe, expect, it } from "vitest";
import {
	type LatestDeployment,
	type PlannedService,
	progressTone,
	type QueuedState,
	rolloutHeadline,
	summarizeRollout,
} from "./progress-model";

const planned: PlannedService[] = [
	{ id: "svc_db", name: "ghost-db", dependsOn: [] },
	{ id: "svc_app", name: "ghost", dependsOn: ["ghost-db"] },
];
const queued: QueuedState[] = [
	{ serviceId: "svc_db", state: "queued", deploymentId: "dep_1", error: null },
	{ serviceId: "svc_app", state: "waiting", deploymentId: null, error: null },
];
const dep = (
	serviceId: string,
	status: LatestDeployment["status"],
	id = `dep_${serviceId}`,
): LatestDeployment => ({
	id,
	serviceId,
	status,
	error: null,
});

describe("summarizeRollout", () => {
	it("shows a dependent service as waiting until the server queues it", () => {
		const s = summarizeRollout(planned, queued, [dep("svc_db", "deploying")]);
		expect(s.services.map((x) => x.state)).toEqual(["deploying", "waiting"]);
		expect(s.finished).toBe(false);
		expect(rolloutHeadline(s)).toBe("0 of 2 running");
	});

	it("fails a waiting service whose dependency did not come up, down the chain", () => {
		const chain: PlannedService[] = [
			...planned,
			{ id: "svc_web", name: "ghost-web", dependsOn: ["ghost"] },
		];
		const s = summarizeRollout(
			chain,
			[...queued, { serviceId: "svc_web", state: "waiting", deploymentId: null, error: null }],
			[dep("svc_db", "failed")],
		);
		expect(s.services.map((x) => x.state)).toEqual(["failed", "failed", "failed"]);
		expect(s.services[1]?.error).toBe("Not deployed because ghost-db did not come up.");
		expect(s.services[2]?.error).toBe("Not deployed because ghost did not come up.");
		expect(s.finished).toBe(true);
		expect(rolloutHeadline(s)).toBe("3 of 3 did not come up");
	});

	it("keeps a service waiting while its dependency is still running", () => {
		const s = summarizeRollout(planned, queued, [dep("svc_db", "deploying")]);
		expect(s.services[1]?.state).toBe("waiting");
	});

	it("takes the newest deployment per service", () => {
		const s = summarizeRollout(planned, queued, [
			dep("svc_db", "succeeded", "new"),
			dep("svc_db", "failed", "old"),
		]);
		expect(s.services[0]?.deploymentId).toBe("new");
		expect(s.succeeded).toBe(1);
	});

	it("finishes when every service reached a terminal state", () => {
		const s = summarizeRollout(planned, queued, [
			dep("svc_db", "succeeded"),
			dep("svc_app", "succeeded"),
		]);
		expect(s.finished).toBe(true);
		expect(rolloutHeadline(s)).toBe("All 2 services are running");
	});

	it("reports a failure that the server could not queue", () => {
		const s = summarizeRollout(
			planned,
			[
				{ serviceId: "svc_db", state: "failed", deploymentId: null, error: "Node is offline" },
				{ serviceId: "svc_app", state: "waiting", deploymentId: null, error: null },
			],
			[],
		);
		expect(s.services[0]).toMatchObject({
			state: "failed",
			error: "Node is offline",
			finished: true,
		});
		// The dependent is never queued by the server, so it cannot stay "waiting".
		expect(s.services[1]).toMatchObject({ state: "failed", finished: true });
		expect(s.finished).toBe(true);
	});

	it("counts failed and rolled back services in the headline", () => {
		const s = summarizeRollout(planned, queued, [
			dep("svc_db", "succeeded"),
			dep("svc_app", "rolled_back"),
		]);
		expect(s.finished).toBe(true);
		expect(s.failed).toBe(1);
		expect(rolloutHeadline(s)).toBe("1 of 2 did not come up");
	});
});

describe("progressTone", () => {
	it("maps final and in-flight states", () => {
		expect(progressTone("succeeded")).toBe("success");
		expect(progressTone("failed")).toBe("danger");
		expect(progressTone("rolled_back")).toBe("warn");
		expect(progressTone("waiting")).toBe("muted");
		expect(progressTone("healthcheck")).toBe("accent");
	});
});
