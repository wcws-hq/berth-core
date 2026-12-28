import { describe, expect, it } from "vitest";
import {
	buildChecklist,
	type ChecklistFacts,
	checklistProgress,
	dismissalKey,
	nextStep,
	readDismissed,
	writeDismissed,
} from "./checklist-model";

const EMPTY: ChecklistFacts = {
	serversOnline: 0,
	serversTotal: 0,
	projects: 0,
	firstProjectId: null,
	services: 0,
	servicesRunning: 0,
	servicesWithDomain: 0,
	domainTarget: null,
	backupDestinations: 0,
	notificationChannels: 0,
};

const byId = (facts: ChecklistFacts) =>
	Object.fromEntries(buildChecklist(facts).map((i) => [i.id, i]));

describe("buildChecklist", () => {
	it("starts with every step open on a fresh installation", () => {
		const items = buildChecklist(EMPTY);
		expect(items.map((i) => i.id)).toEqual([
			"server",
			"project",
			"service",
			"domain",
			"backup",
			"notifications",
		]);
		expect(items.every((i) => !i.done)).toBe(true);
		expect(checklistProgress(items)).toEqual({ done: 0, total: 6, complete: false });
		expect(nextStep(items)?.id).toBe("server");
	});

	it("ticks each step from real counts", () => {
		const items = byId({
			serversOnline: 2,
			serversTotal: 3,
			projects: 1,
			firstProjectId: "prj_1",
			services: 4,
			servicesRunning: 3,
			servicesWithDomain: 1,
			domainTarget: { projectId: "prj_1", serviceId: "svc_9" },
			backupDestinations: 1,
			notificationChannels: 1,
		});
		for (const item of Object.values(items)) expect(item.done, item.id).toBe(true);
		expect(items.server?.hint).toBe("2 servers connected.");
		expect(items.service?.hint).toBe("3 services running.");
		expect(checklistProgress(Object.values(items)).complete).toBe(true);
		expect(nextStep(Object.values(items))).toBeUndefined();
	});

	it("does not count a server that is added but offline", () => {
		const { server } = byId({ ...EMPTY, serversOnline: 0, serversTotal: 1 });
		expect(server?.done).toBe(false);
		expect(server?.hint).toContain("not online yet");
	});

	it("says so when a service exists but nothing is running", () => {
		const { service } = byId({ ...EMPTY, services: 2, servicesRunning: 0 });
		expect(service?.done).toBe(false);
		expect(service?.hint).toContain("not running yet");
	});

	it("sends each step to the right screen and guide", () => {
		const items = byId({
			...EMPTY,
			firstProjectId: "prj_1",
			domainTarget: { projectId: "prj_1", serviceId: "svc_9" },
		});
		expect(items.server).toMatchObject({
			to: "/nodes",
			guide: "getting-started/connect-your-first-server",
		});
		expect(items.service).toMatchObject({
			to: "/projects/prj_1/services/new",
			guide: "getting-started/deploy-your-first-app",
		});
		expect(items.domain).toMatchObject({
			to: "/projects/prj_1/services/svc_9?tab=domains",
			guide: "getting-started/add-a-domain",
		});
		expect(items.backup).toMatchObject({ to: "/backups", guide: "operate/backup-destinations" });
		expect(items.notifications).toMatchObject({
			to: "/settings/notifications",
			guide: "operate/notifications",
		});
	});

	it("falls back to the projects list when there is nowhere more specific", () => {
		const items = byId(EMPTY);
		expect(items.service?.to).toBe("/projects");
		expect(items.domain?.to).toBe("/projects");
	});

	it("leaves out a step whose data could not be read", () => {
		const items = buildChecklist({ projects: 1, notificationChannels: 0 });
		expect(items.map((i) => i.id)).toEqual(["project", "notifications"]);
		expect(checklistProgress(items)).toEqual({ done: 1, total: 2, complete: false });
		expect(checklistProgress([]).complete).toBe(false);
	});
});

describe("dismissal", () => {
	function memoryStorage() {
		const data = new Map<string, string>();
		return {
			getItem: (k: string) => data.get(k) ?? null,
			setItem: (k: string, v: string) => void data.set(k, v),
			removeItem: (k: string) => void data.delete(k),
		};
	}

	it("is kept per user", () => {
		const storage = memoryStorage();
		writeDismissed(storage, "usr_a", true);
		expect(readDismissed(storage, "usr_a")).toBe(true);
		expect(readDismissed(storage, "usr_b")).toBe(false);
		expect(dismissalKey("usr_a")).not.toBe(dismissalKey("usr_b"));
	});

	it("can be undone", () => {
		const storage = memoryStorage();
		writeDismissed(storage, "usr_a", true);
		writeDismissed(storage, "usr_a", false);
		expect(readDismissed(storage, "usr_a")).toBe(false);
	});

	it("survives storage that throws", () => {
		const broken = {
			getItem: () => {
				throw new Error("denied");
			},
			setItem: () => {
				throw new Error("denied");
			},
			removeItem: () => {
				throw new Error("denied");
			},
		};
		expect(readDismissed(broken, "usr_a")).toBe(false);
		expect(() => writeDismissed(broken, "usr_a", true)).not.toThrow();
	});
});
