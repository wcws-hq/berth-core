import type { PruneResult, PruneTargets } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	canRunPrune,
	defaultCleanupForm,
	describeFreed,
	filterRows,
	formatRange,
	NO_TARGETS,
	PRUNE_TARGET_INFO,
	PRUNE_TARGET_ORDER,
	sameTargets,
	scheduleToForm,
	summarizePrune,
	toPruneBody,
	toScheduleBody,
	usageBars,
	VOLUME_CONFIRM_TEXT,
	validateCleanupForm,
} from "./cleanup-model";

const NOW = new Date("2026-11-15T10:00:00Z");

const result = (over: Partial<PruneResult> = {}): PruneResult => ({
	dryRun: true,
	reclaimedBytes: 0,
	measured: false,
	images: [],
	containers: [],
	volumes: [],
	buildCache: null,
	failed: [],
	truncated: false,
	...over,
});

const summaryOf = () => ({ images: 1, containers: 0, volumes: 0, buildCacheRecords: 0, failed: 0 });

const only = (key: keyof PruneTargets): PruneTargets => ({ ...NO_TARGETS, [key]: true });

describe("prune preview summary", () => {
	it("says there is nothing to do for an empty plan", () => {
		const s = summarizePrune(result());
		expect(s.empty).toBe(true);
		expect(s.headline).toBe("Nothing to clean up");
		expect(s.lines).toEqual([]);
	});

	it("lists only the kinds that have items and totals them", () => {
		const s = summarizePrune(
			result({
				reclaimedBytes: 3 * 1024 ** 3,
				images: [
					{ id: "a", name: "api:1", sizeBytes: 1024 },
					{ id: "b", name: "api:2", sizeBytes: 2048 },
				],
				volumes: [{ id: "v", name: "old-data", sizeBytes: null }],
				buildCache: { records: 4, reclaimedBytes: 500 },
			}),
		);
		expect(s.lines.map((l) => [l.kind, l.count, l.bytes])).toEqual([
			["images", 2, 3072],
			["volumes", 1, null],
			["buildCache", 4, 500],
		]);
		expect(s.totalItems).toBe(7);
		expect(s.headline).toBe("Would remove 7 items and free about 3.00 GiB");
	});

	it("uses the past tense for a finished run and counts failures", () => {
		const s = summarizePrune(
			result({
				dryRun: false,
				reclaimedBytes: 2048,
				containers: [{ id: "c", name: "web-old", sizeBytes: null }],
				failed: [{ kind: "image", name: "x", reason: "in use" }],
			}),
		);
		expect(s.headline).toBe("Removed 1 item and freed 2.00 KiB");
		expect(s.failed).toBe(1);
	});

	it("gives a range when shared layers make the figure uncertain", () => {
		const images = [{ id: "a", name: "api:1", sizeBytes: 9 * 1024 ** 3 }];
		expect(
			summarizePrune(
				result({ images, reclaimedBytes: 2 * 1024 ** 3, reclaimedMaxBytes: 9 * 1024 ** 3 }),
			).headline,
		).toBe("Would remove 1 item and free at least 2.00 GiB, at most about 9.00 GiB");
		expect(
			summarizePrune(result({ images, reclaimedBytes: 0, reclaimedMaxBytes: 9 * 1024 ** 3 }))
				.headline,
		).toBe("Would remove 1 item and free an amount that is not known, at most about 9.00 GiB");
	});

	it("states a figure measured on the disk as measured and leaves out a size nobody knows", () => {
		const containers = [{ id: "c", name: "web-old", sizeBytes: null }];
		const measured = summarizePrune(
			result({ dryRun: false, measured: true, reclaimedBytes: 1024 ** 3, containers }),
		);
		expect(measured.headline).toBe("Removed 1 item and freed 1.00 GiB on the disk");
		expect(measured.measured).toBe(true);
		expect(summarizePrune(result({ containers })).headline).toBe("Would remove 1 item");
	});

	it("marks a freed figure as an estimate unless the run measured it", () => {
		expect(describeFreed(null, null)).toBe("-");
		expect(describeFreed(2048, { ...summaryOf(), measured: true })).toBe("2.00 KiB");
		expect(describeFreed(2048, summaryOf())).toBe("about 2.00 KiB");
		expect(describeFreed(2048, null)).toBe("about 2.00 KiB");
		// A run that tried and could not read the disk vouches only for a certain minimum, and says why.
		const noted = { ...summaryOf(), measured: false, measuredNote: "No mount found." };
		expect(describeFreed(2048, noted)).toBe("at least 2.00 KiB");
		expect(describeFreed(0, noted)).toBe("not measured");
	});
});

describe("untagged images target", () => {
	it("is explained in plain words and listed first", () => {
		expect(PRUNE_TARGET_INFO.untaggedImages.description).toBe(
			"Leftovers from builds that have no name and no container. Safe to remove.",
		);
		expect(PRUNE_TARGET_ORDER[0]).toBe("untaggedImages");
	});

	it("is preselected for a new schedule and for a manual cleanup", () => {
		expect(defaultCleanupForm().targets.untaggedImages).toBe(true);
	});
});

describe("prune targets and the run guard", () => {
	it("compares target sets", () => {
		expect(sameTargets(only("buildCache"), only("buildCache"))).toBe(true);
		expect(sameTargets(only("buildCache"), only("unusedImages"))).toBe(false);
	});

	it("builds a dry-run body that never carries a confirmation", () => {
		expect(toPruneBody("nod_1", only("unusedVolumes"), { dryRun: true })).toEqual({
			id: "nod_1",
			targets: only("unusedVolumes"),
			dryRun: true,
			confirm: false,
		});
	});

	it("sets confirm only when volumes are included and the phrase matches", () => {
		const volumes = only("unusedVolumes");
		expect(toPruneBody("n", volumes, { dryRun: false, typed: VOLUME_CONFIRM_TEXT }).confirm).toBe(
			true,
		);
		expect(toPruneBody("n", volumes, { dryRun: false, typed: "yes" }).confirm).toBe(false);
		expect(
			toPruneBody("n", only("danglingImages"), { dryRun: false, typed: VOLUME_CONFIRM_TEXT })
				.confirm,
		).toBe(false);
	});

	it("allows a run only after a preview of the same targets, and typed text for volumes", () => {
		const images = only("danglingImages");
		expect(canRunPrune(images, null, "")).toBe(false);
		expect(canRunPrune(images, only("unusedImages"), "")).toBe(false);
		expect(canRunPrune(images, images, "")).toBe(true);
		expect(canRunPrune(NO_TARGETS, NO_TARGETS, "")).toBe(false);
		const volumes = only("unusedVolumes");
		expect(canRunPrune(volumes, volumes, "")).toBe(false);
		expect(canRunPrune(volumes, volumes, VOLUME_CONFIRM_TEXT)).toBe(true);
	});
});

describe("cleanup schedule form", () => {
	it("starts with safe targets on a weekly schedule", () => {
		const form = defaultCleanupForm();
		expect(form.targets).toEqual({
			...NO_TARGETS,
			untaggedImages: true,
			danglingImages: true,
			stoppedContainers: true,
		});
		expect(form.cron).toBe("0 3 * * 0");
		expect(validateCleanupForm(form, { canBuild: false }, NOW)).toEqual({});
	});

	it("requires a target, a cron that fires at most hourly, and a confirmation for volumes", () => {
		const form = { ...defaultCleanupForm(), targets: NO_TARGETS, cron: "*/30 * * * *" };
		expect(validateCleanupForm(form, { canBuild: true }, NOW)).toEqual({
			targets: "Choose at least one kind of resource.",
			cron: "Cleanups cannot be scheduled more often than every 60 minutes.",
		});
		const volumes = { ...defaultCleanupForm(), targets: only("unusedVolumes") };
		expect(validateCleanupForm(volumes, { canBuild: true }, NOW).confirmVolumes).toBeDefined();
		expect(
			validateCleanupForm({ ...volumes, confirmVolumes: true }, { canBuild: true }, NOW),
		).toEqual({});
	});

	it("refuses build cache on a node that does not build", () => {
		const form = { ...defaultCleanupForm(), targets: only("buildCache") };
		expect(validateCleanupForm(form, { canBuild: false }, NOW).targets).toMatch(/does not build/);
		expect(validateCleanupForm(form, { canBuild: true }, NOW)).toEqual({});
	});

	it("maps the form to the API body and back", () => {
		const form = {
			targets: only("unusedVolumes"),
			cron: " 0 4 * * * ",
			enabled: false,
			confirmVolumes: true,
		};
		const body = toScheduleBody("nod_1", form);
		expect(body).toEqual({
			id: "nod_1",
			cron: "0 4 * * *",
			targets: only("unusedVolumes"),
			enabled: false,
			confirm: true,
		});
		const back = scheduleToForm({ cron: body.cron, targets: body.targets, enabled: body.enabled });
		expect(back).toEqual({ ...form, cron: "0 4 * * *", confirmVolumes: false });
		expect(scheduleToForm(null)).toEqual(defaultCleanupForm());
	});

	it("does not send a confirmation for a schedule without volumes", () => {
		const form = { ...defaultCleanupForm(), confirmVolumes: true };
		expect(toScheduleBody("n", form).confirm).toBe(false);
	});
});

describe("resource search and disk usage", () => {
	it("matches every word, case-insensitively", () => {
		const rows = [{ t: "Web api ghcr.io/acme/api:2" }, { t: "worker queue" }];
		const text = (r: { t: string }) => r.t;
		expect(filterRows(rows, "", text)).toHaveLength(2);
		expect(filterRows(rows, "API acme", text)).toEqual([rows[0]]);
		expect(filterRows(rows, "api queue", text)).toEqual([]);
	});

	it("sizes bars against the largest category and totals what can be freed", () => {
		const usage = (count: number, sizeBytes: number, reclaimableBytes: number) => ({
			count,
			sizeBytes,
			reclaimableBytes,
		});
		const { bars, reclaimableBytes } = usageBars({
			images: usage(10, 1000, 250),
			containers: usage(2, 100, 0),
			volumes: usage(3, 500, 500),
			buildCache: usage(0, 0, 0),
		});
		expect(bars.map((b) => [b.id, b.percent, b.reclaimablePercent])).toEqual([
			["images", 100, 25],
			["volumes", 50, 100],
			["containers", 10, 0],
			["buildCache", 0, 0],
		]);
		expect(reclaimableBytes).toBe(750);
	});

	it("reports a range for images and what is certainly in use", () => {
		const { bars, reclaimableBytes, reclaimableMaxBytes, inUseBytes } = usageBars({
			images: { count: 10, sizeBytes: 1000, reclaimableBytes: 100, reclaimableMaxBytes: 700 },
			containers: { count: 0, sizeBytes: 0, reclaimableBytes: 0 },
			volumes: { count: 1, sizeBytes: 200, reclaimableBytes: 0, reclaimableMaxBytes: 0 },
			buildCache: { count: 0, sizeBytes: 0, reclaimableBytes: 0 },
		});
		expect(bars[0]).toMatchObject({
			id: "images",
			reclaimablePercent: 10,
			reclaimableMaxPercent: 70,
			reclaimableMaxBytes: 700,
		});
		expect([reclaimableBytes, reclaimableMaxBytes, inUseBytes]).toEqual([100, 700, 500]);
		expect(formatRange(100, 700)).toBe("100 B to 700 B");
		expect(formatRange(0, 700)).toBe("at most about 700 B");
		expect(formatRange(700, 700)).toBe("700 B");
	});
});
