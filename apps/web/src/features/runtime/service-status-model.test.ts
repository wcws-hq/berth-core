import { describe, expect, it } from "vitest";
import { actionAvailability, liveState, type ServiceStatus } from "./service-status-model";

const base: ServiceStatus = {
	serviceId: "svc_1",
	desiredState: "running",
	node: { id: "nod_1", name: "edge-1", status: "online", online: true },
	activeRevision: {
		id: "rev_1",
		number: 3,
		deploymentId: "dep_1",
		image: "traefik/whoami:v1.12.0",
		deployedAt: "2026-01-01T00:00:00Z",
	},
	latestDeployment: {
		id: "dep_1",
		status: "succeeded",
		trigger: "manual",
		revisionId: "rev_1",
		error: null,
		queuedAt: "2026-01-01T00:00:00Z",
		finishedAt: "2026-01-01T00:00:30Z",
	},
	runtime: {
		phase: "running",
		readyReplicas: 2,
		desiredReplicas: 2,
		message: null,
		revisionId: "rev_1",
		updatedAt: "2026-01-01T00:01:00Z",
	},
	runtimeNote: null,
};

const withRuntime = (over: Partial<NonNullable<ServiceStatus["runtime"]>>): ServiceStatus => ({
	...base,
	runtime: { ...(base.runtime as NonNullable<ServiceStatus["runtime"]>), ...over },
});

describe("liveState", () => {
	it("shows a running service with its replica count", () => {
		expect(liveState(base)).toMatchObject({
			label: "Running",
			detail: "2/2 ready",
			tone: "success",
		});
	});

	it("calls a running phase with missing replicas degraded", () => {
		expect(liveState(withRuntime({ readyReplicas: 1 }))).toMatchObject({
			label: "Degraded",
			tone: "warn",
		});
	});

	it("puts a deployment in flight ahead of the node's report", () => {
		const status: ServiceStatus = {
			...base,
			latestDeployment: {
				...(base.latestDeployment as NonNullable<ServiceStatus["latestDeployment"]>),
				status: "deploying",
			},
		};
		expect(liveState(status)).toMatchObject({ label: "Deploying", tone: "accent", live: true });
	});

	it("explains missing runtime state", () => {
		expect(
			liveState({
				...base,
				runtime: null,
				node: { id: "n", name: "edge-1", status: "offline", online: false },
			}),
		).toMatchObject({
			label: "Node offline",
			tone: "danger",
		});
		expect(
			liveState({ ...base, runtime: null, activeRevision: null, latestDeployment: null }),
		).toMatchObject({
			label: "Not deployed",
		});
		expect(liveState({ ...base, desiredState: "stopped" })).toMatchObject({
			label: "Stopped",
			tone: "muted",
		});
	});

	it("maps failure and startup phases", () => {
		expect(liveState(withRuntime({ phase: "failed", message: "crash loop" }))).toMatchObject({
			label: "Failed",
			detail: "crash loop",
			tone: "danger",
		});
		expect(liveState(withRuntime({ phase: "pulling" }))).toMatchObject({
			label: "Pulling image",
			live: true,
		});
	});
});

describe("actionAvailability", () => {
	it("offers Deploy first, then Redeploy, restart, stop and rollback", () => {
		expect(actionAvailability(undefined).deploy.label).toBe("Deploy");
		expect(actionAvailability({ ...base, activeRevision: null }).restart).toBe(false);
		const running = actionAvailability(base);
		expect(running).toMatchObject({
			deploy: { label: "Redeploy", disabled: false },
			restart: true,
			stop: true,
			start: false,
			rollback: true,
		});
	});

	it("offers Start instead of Stop for a stopped service and locks everything during a deployment", () => {
		expect(actionAvailability({ ...base, desiredState: "stopped" })).toMatchObject({
			start: true,
			stop: false,
			restart: false,
		});
		const busy = actionAvailability({
			...base,
			latestDeployment: {
				...(base.latestDeployment as NonNullable<ServiceStatus["latestDeployment"]>),
				status: "building",
			},
		});
		expect(busy).toMatchObject({
			deploy: { disabled: true },
			restart: false,
			stop: false,
			rollback: false,
		});
	});
});
