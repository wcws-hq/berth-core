import { describe, expect, it } from "vitest";
import { serviceState } from "./service-state";

describe("service state shown in the service list", () => {
	it("says a never deployed service is not deployed, even though it is meant to run", () => {
		const s = serviceState({ lastDeployment: null, desiredState: "running" });
		expect(s.label).toBe("Not deployed");
		expect(s.tone).toBe("muted");
	});

	it("shows a pulsing deploying state while a deployment is in flight", () => {
		for (const status of [
			"queued",
			"building",
			"pushing",
			"scanning",
			"deploying",
			"healthcheck",
		] as const) {
			const s = serviceState({ lastDeployment: status, desiredState: "running" });
			expect(s.label).toBe("Deploying");
			expect(s.live).toBe(true);
		}
	});

	it("shows a failed latest deployment in the error tone", () => {
		const s = serviceState({ lastDeployment: "failed", desiredState: "running" });
		expect(s.label).toBe("Deploy failed");
		expect(s.tone).toBe("danger");
	});

	it("shows running only after a successful deployment of a service meant to run", () => {
		expect(serviceState({ lastDeployment: "succeeded", desiredState: "running" })).toMatchObject({
			label: "Running",
			tone: "success",
		});
		expect(serviceState({ lastDeployment: "succeeded", desiredState: "stopped" }).label).toBe(
			"Stopped",
		);
	});

	it("does not call a cancelled or rolled back latest deployment running", () => {
		expect(serviceState({ lastDeployment: "cancelled", desiredState: "running" }).label).toBe(
			"Rolled back",
		);
		expect(serviceState({ lastDeployment: "rolled_back", desiredState: "running" }).tone).toBe(
			"warn",
		);
	});
});
