import { describe, expect, it } from "vitest";
import {
	applyState,
	confirmText,
	progressSteps,
	releaseBanner,
	type UpdateOverview,
} from "./updates-model";

const overview = (over: Partial<UpdateOverview> = {}): UpdateOverview =>
	({
		currentVersion: "1.0.0",
		settings: {
			manifestUrl: "https://u.example.com/release.json",
			urlSource: "settings",
			channel: "stable",
			channelSource: "default",
			autoCheck: true,
			autoAgents: true,
		},
		pinnedKeys: 1,
		check: { checkedAt: null, ok: null, error: null },
		release: null,
		hostUpdater: { ready: true, unattended: false, version: "1.0.0" },
		progress: null,
		rollbackVersion: "0.9.0",
		history: [],
		...over,
	}) as UpdateOverview;

const release = (
	state: "available" | "required" | "up-to-date" | "blocked",
	reason: string | null = null,
) => ({ version: "1.1.0", assessment: { state, reason } }) as UpdateOverview["release"];

describe("updates model", () => {
	it("explains why nothing can be installed", () => {
		expect(releaseBanner(overview({ pinnedKeys: 0 })).label).toBe("No release key");
		expect(
			releaseBanner(overview({ settings: { ...overview().settings, manifestUrl: null } })).label,
		).toBe("Not configured");
		expect(
			releaseBanner(overview({ check: { checkedAt: null, ok: false, error: "refused" } })).text,
		).toBe("refused");
	});
	it("shows up to date, available, required and blocked", () => {
		expect(releaseBanner(overview({ release: release("up-to-date") })).label).toBe("Up to date");
		expect(releaseBanner(overview({ release: release("available") })).label).toBe(
			"Update available",
		);
		expect(releaseBanner(overview({ release: release("required") })).tone).toBe("danger");
		expect(releaseBanner(overview({ release: release("blocked", "go via 1.0.5") })).text).toBe(
			"go via 1.0.5",
		);
	});
	it("lets only owners install, and only an available release with a host updater", () => {
		const o = overview({ release: release("available") });
		expect(applyState(o, true).allowed).toBe(true);
		expect(applyState(o, false).allowed).toBe(false);
		expect(
			applyState({ ...o, hostUpdater: { ready: false, unattended: false, version: null } }, true)
				.allowed,
		).toBe(false);
		expect(applyState(overview({ release: release("up-to-date") }), true).allowed).toBe(false);
	});
	it("walks the live steps in order", () => {
		const steps = progressSteps("loading");
		expect(steps.find((s) => s.id === "backing_up")?.state).toBe("done");
		expect(steps.find((s) => s.id === "loading")?.state).toBe("active");
		expect(steps.find((s) => s.id === "healthy")?.state).toBe("pending");
		expect(progressSteps("healthy").every((s) => s.state === "done")).toBe(true);
	});
	it("tells about the short downtime, the backup and the rollback", () => {
		const text = confirmText(overview());
		expect(text).toMatch(/restarts/);
		expect(text).toMatch(/backup/);
		expect(text).toMatch(/0\.9\.0/);
	});
});
