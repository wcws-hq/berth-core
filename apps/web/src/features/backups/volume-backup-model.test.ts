import { describe, expect, it } from "vitest";
import { currentRestore } from "./backup-model";
import { validateScheduleForm } from "./cron-model";
import {
	latestRunByVolume,
	restoreCopy,
	restoreGuard,
	runBody,
	schedulesByVolume,
	scheduleUpsertBody,
	subjectLabel,
	toVolumeScheduleBody,
	validateSubject,
} from "./volume-backup-model";

describe("subject label", () => {
	it("names the volume next to its service and leaves databases alone", () => {
		expect(subjectLabel({ kind: "volume", serviceName: "shop", volumeName: "uploads" })).toBe(
			"shop / uploads",
		);
		expect(subjectLabel({ kind: "database", serviceName: "shop-db", volumeName: null })).toBe(
			"shop-db",
		);
		expect(subjectLabel({ kind: "volume", serviceName: null, volumeName: "uploads" })).toBe(
			"deleted / uploads",
		);
	});
});

describe("restore guard", () => {
	it("always asks for the name of a database", () => {
		const guard = restoreGuard({
			kind: "database",
			serviceName: "shop-db",
			serviceStopped: true,
			typed: "",
		});
		expect(guard).toEqual({
			requiresName: true,
			requireText: "shop-db",
			canSubmit: false,
			confirm: undefined,
		});
		expect(
			restoreGuard({
				kind: "database",
				serviceName: "shop-db",
				serviceStopped: null,
				typed: "shop-db",
			}),
		).toMatchObject({ canSubmit: true, confirm: "shop-db" });
	});

	it("lets a stopped service restore a volume without typing and sends no confirm", () => {
		expect(
			restoreGuard({ kind: "volume", serviceName: "shop", serviceStopped: true, typed: "" }),
		).toEqual({ requiresName: false, requireText: null, canSubmit: true, confirm: undefined });
	});

	it("needs the exact name for a volume of a running or unknown service", () => {
		for (const serviceStopped of [false, null]) {
			const base = { kind: "volume", serviceName: "shop", serviceStopped } as const;
			expect(restoreGuard({ ...base, typed: "" }).canSubmit).toBe(false);
			expect(restoreGuard({ ...base, typed: "Shop" }).canSubmit).toBe(false);
			expect(restoreGuard({ ...base, typed: "shop" })).toMatchObject({
				canSubmit: true,
				confirm: "shop",
			});
		}
	});

	it("never submits for a service without a name", () => {
		expect(
			restoreGuard({ kind: "volume", serviceName: "", serviceStopped: true, typed: "" }).canSubmit,
		).toBe(false);
	});

	it("spells out the overwrite for both kinds", () => {
		const volume = restoreCopy({ kind: "volume", serviceName: "shop", volumeName: "uploads" });
		expect(volume.title).toBe("Restore volume uploads of shop?");
		expect(volume.warningTitle).toMatch(/overwrites the files/);
		expect(
			restoreCopy({ kind: "database", serviceName: "db", volumeName: null }).warningTitle,
		).toMatch(/overwrites the live database/);
	});
});

describe("volume schedule mapping", () => {
	const values = {
		targetId: "tgt_1",
		cron: " 30 2 * * * ",
		retentionCount: "14",
		retentionDays: "",
		enabled: true,
	};

	it("maps a valid form to a volume upsert with its retention", () => {
		expect(validateScheduleForm(values)).toEqual({});
		expect(toVolumeScheduleBody("svc_1", "uploads", { ...values, retentionDays: "30" })).toEqual({
			serviceId: "svc_1",
			targetId: "tgt_1",
			kind: "volume",
			volumeName: "uploads",
			cron: "30 2 * * *",
			retentionCount: 14,
			retentionDays: 30,
			enabled: true,
		});
	});

	it("keeps the kind and volume when a schedule row is patched", () => {
		const row = {
			serviceId: "svc_1",
			targetId: "tgt_1",
			kind: "volume",
			volumeName: "uploads",
			cron: "0 3 * * *",
			retentionCount: 7,
			retentionDays: null,
			enabled: true,
		} as const;
		expect(scheduleUpsertBody(row, { enabled: false })).toEqual({
			serviceId: "svc_1",
			targetId: "tgt_1",
			kind: "volume",
			volumeName: "uploads",
			cron: "0 3 * * *",
			retentionCount: 7,
			retentionDays: null,
			enabled: false,
		});
		const database = scheduleUpsertBody({ ...row, kind: "database", volumeName: null });
		expect(database).not.toHaveProperty("volumeName");
		expect(database.kind).toBe("database");
	});

	it("groups schedules by the volume they back up", () => {
		const grouped = schedulesByVolume([
			{ kind: "volume", volumeName: "uploads", id: "a" },
			{ kind: "database", volumeName: null, id: "b" },
			{ kind: "volume", volumeName: "uploads", id: "c" },
			{ kind: "volume", volumeName: "cache", id: "d" },
		] as const);
		expect([...grouped.keys()].sort()).toEqual(["cache", "uploads"]);
		expect(grouped.get("uploads")?.map((s) => s.id)).toEqual(["a", "c"]);
	});
});

describe("backup subject", () => {
	it("asks for a volume only when the kind is volume", () => {
		expect(validateSubject({ kind: "database", serviceId: "", volumeName: "" })).toEqual({
			serviceId: "Pick a database.",
		});
		expect(validateSubject({ kind: "volume", serviceId: "", volumeName: "" })).toEqual({
			serviceId: "Pick a service.",
			volumeName: "Pick a volume.",
		});
		expect(validateSubject({ kind: "volume", serviceId: "svc_1", volumeName: "data" })).toEqual({});
	});

	it("builds a run body that names the volume only for volume backups", () => {
		expect(runBody({ kind: "volume", serviceId: "svc_1", volumeName: "data" }, "tgt_1")).toEqual({
			serviceId: "svc_1",
			targetId: "tgt_1",
			kind: "volume",
			volumeName: "data",
		});
		const database = runBody(
			{ kind: "database", serviceId: "svc_2", volumeName: "stale" },
			"tgt_1",
		);
		expect(database).toEqual({ serviceId: "svc_2", targetId: "tgt_1", kind: "database" });
	});

	it("finds the newest run of each volume", () => {
		const latest = latestRunByVolume([
			{ id: "a", volumeName: "data", startedAt: "2026-11-01T00:00:00Z", status: "succeeded" },
			{ id: "b", volumeName: "data", startedAt: "2026-11-03T00:00:00Z", status: "failed" },
			{ id: "c", volumeName: null, startedAt: "2026-11-04T00:00:00Z", status: "succeeded" },
		]);
		expect([...latest.keys()]).toEqual(["data"]);
		expect(latest.get("data")?.id).toBe("b");
	});
});

describe("volume restore progress", () => {
	it("carries the volume of a running restore from its run row", () => {
		const view = currentRestore(null, [
			{
				id: "run_1",
				serviceId: "svc_1",
				volumeName: "uploads",
				restoreStatus: "running",
				restoreError: null,
				restoreStartedAt: "2026-11-15T10:00:00.000Z",
				restoreFinishedAt: null,
			},
		]);
		expect(view).toMatchObject({ kind: "restore", status: "running", volume: "uploads" });
	});
});
