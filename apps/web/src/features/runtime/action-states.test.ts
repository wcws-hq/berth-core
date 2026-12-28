import { describe, expect, it } from "vitest";
import { actionStates, type ServiceStatus } from "./service-status-model";

const running: ServiceStatus = {
	serviceId: "svc_1",
	desiredState: "running",
	node: { id: "nod_1", name: "edge-1", status: "online", online: true },
	activeRevision: {
		id: "rev_1",
		number: 3,
		deploymentId: "dep_1",
		image: "app:1",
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
	runtime: null,
	runtimeNote: null,
};

const allowed = { canDeploy: true, canTerminal: true, sourceType: "git" as const };

describe("actionStates", () => {
	it("enables everything for a running service when the user may", () => {
		const s = actionStates(running, allowed);
		for (const key of ["deploy", "rebuild", "reload", "stop", "terminal"] as const) {
			expect(s[key], key).toEqual({ disabled: false, reason: null });
		}
		expect(s.showStart).toBe(false);
	});

	it("keeps actions visible but disabled, with the permission as the reason", () => {
		const s = actionStates(running, { ...allowed, canDeploy: false, canTerminal: false });
		for (const key of ["deploy", "rebuild", "reload", "stop"] as const) {
			expect(s[key]).toEqual({ disabled: true, reason: "You need the service:deploy permission." });
		}
		expect(s.terminal.reason).toBe("You need the terminal:exec permission.");
	});

	it("disables deploy actions while a deployment is in flight", () => {
		const busy: ServiceStatus = {
			...running,
			latestDeployment: {
				...(running.latestDeployment as NonNullable<ServiceStatus["latestDeployment"]>),
				status: "building",
			},
		};
		const s = actionStates(busy, allowed);
		for (const key of ["deploy", "rebuild", "reload", "stop"] as const) {
			expect(s[key].reason).toBe("A deployment is in progress.");
		}
	});

	it("explains why an image service cannot rebuild", () => {
		const s = actionStates(running, { ...allowed, sourceType: "image" });
		expect(s.rebuild).toMatchObject({ disabled: true });
		expect(s.rebuild.reason).toMatch(/nothing to build/);
		expect(s.deploy.disabled).toBe(false);
	});

	it("offers Start instead of Stop for a stopped service and disables reload and terminal", () => {
		const s = actionStates({ ...running, desiredState: "stopped" }, allowed);
		expect(s.showStart).toBe(true);
		expect(s.start.disabled).toBe(false);
		expect(s.reload.reason).toBe("The service is stopped.");
		expect(s.terminal.reason).toBe("The service is stopped.");
	});

	it("tells a never deployed service to deploy first", () => {
		const s = actionStates({ ...running, activeRevision: null, latestDeployment: null }, allowed);
		expect(s.reload.reason).toBe("Deploy the service first.");
		expect(s.stop.reason).toBe("Deploy the service first.");
		expect(s.terminal.reason).toBe("The service is not running yet.");
		expect(s.deploy.disabled).toBe(false);
	});

	it("treats an unknown status as not yet deployed", () => {
		expect(actionStates(undefined, allowed).reload.reason).toBe("Deploy the service first.");
	});
});
