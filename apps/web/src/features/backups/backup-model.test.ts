import { describe, expect, it } from "vitest";
import {
	currentRestore,
	destinationSummary,
	EMPTY_DESTINATION,
	restoreConfirmed,
	runDuration,
	toCreateBody,
	toUpdatePatch,
	validateDestinationForm,
} from "./backup-model";

const local = { ...EMPTY_DESTINATION, name: "Nightly", path: "nightly/postgres" };
const s3 = {
	...EMPTY_DESTINATION,
	kind: "s3" as const,
	name: "Offsite",
	bucket: "acme-backups",
	accessKeyId: "AKIA",
	secretAccessKey: "secret",
};

describe("runDuration", () => {
	it("formats from milliseconds to hours", () => {
		const t = "2026-03-10T10:00:00.000Z";
		expect(runDuration(t, "2026-03-10T10:00:00.820Z")).toBe("820 ms");
		expect(runDuration(t, "2026-03-10T10:00:42.000Z")).toBe("42 s");
		expect(runDuration(t, "2026-03-10T10:03:07.000Z")).toBe("3 min 07 s");
		expect(runDuration(t, "2026-03-10T11:12:00.000Z")).toBe("1 h 12 min");
	});

	it("is null while running or for a negative span", () => {
		expect(runDuration("2026-03-10T10:00:00Z", null)).toBeNull();
		expect(runDuration("2026-03-10T10:00:10Z", "2026-03-10T10:00:00Z")).toBeNull();
	});
});

describe("validateDestinationForm", () => {
	it("accepts a local folder and rejects traversal or absolute paths", () => {
		expect(validateDestinationForm(local, "create")).toEqual({});
		expect(validateDestinationForm({ ...local, path: "../etc" }, "create").path).toBeDefined();
		expect(
			validateDestinationForm({ ...local, path: "/var/backups" }, "create").path,
		).toBeDefined();
		expect(validateDestinationForm({ ...local, path: "a/./b" }, "create").path).toBeDefined();
	});

	it("accepts s3 and demands credentials only on create", () => {
		expect(validateDestinationForm(s3, "create")).toEqual({});
		const blank = { ...s3, accessKeyId: "", secretAccessKey: "" };
		expect(Object.keys(validateDestinationForm(blank, "create")).sort()).toEqual([
			"accessKeyId",
			"secretAccessKey",
		]);
		expect(validateDestinationForm(blank, "edit")).toEqual({});
	});

	it("checks bucket, region, endpoint and prefix", () => {
		const errors = validateDestinationForm(
			{ ...s3, bucket: "Bad_Bucket", region: "us east", endpoint: "ftp://x", prefix: "/lead" },
			"create",
		);
		expect(Object.keys(errors).sort()).toEqual(["bucket", "endpoint", "prefix", "region"]);
		expect(validateDestinationForm({ ...s3, endpoint: "http://localhost:9000" }, "create")).toEqual(
			{},
		);
		expect(
			validateDestinationForm({ ...s3, endpoint: "https://x.io/path" }, "create").endpoint,
		).toBeDefined();
	});
});

describe("toCreateBody", () => {
	it("builds the discriminated body without an empty endpoint", () => {
		expect(toCreateBody(local)).toEqual({
			kind: "local",
			name: "Nightly",
			path: "nightly/postgres",
		});
		const body = toCreateBody(s3);
		expect(body.kind).toBe("s3");
		expect("endpoint" in body).toBe(false);
	});
});

describe("toUpdatePatch", () => {
	const existing = {
		name: "Offsite",
		kind: "s3" as const,
		config: {
			endpoint: "https://minio.internal:9000",
			region: "us-east-1",
			bucket: "acme-backups",
			prefix: "",
			forcePathStyle: "true",
		},
	};
	const form = {
		...s3,
		endpoint: "https://minio.internal:9000",
		forcePathStyle: true,
		accessKeyId: "",
		secretAccessKey: "",
	};

	it("sends nothing when nothing changed", () => {
		expect(toUpdatePatch(existing, form)).toEqual({});
	});

	it("sends changed fields, rotated credentials and a cleared endpoint as null", () => {
		expect(
			toUpdatePatch(existing, { ...form, bucket: "other-bucket", secretAccessKey: "rotated" }),
		).toEqual({
			bucket: "other-bucket",
			secretAccessKey: "rotated",
		});
		expect(toUpdatePatch(existing, { ...form, endpoint: "" }).endpoint).toBeNull();
	});
});

describe("destinationSummary", () => {
	it("describes both kinds", () => {
		expect(destinationSummary({ name: "n", kind: "local", config: { path: "nightly" } })).toBe(
			"node:backups/nightly",
		);
		expect(
			destinationSummary({
				name: "n",
				kind: "s3",
				config: { bucket: "b", prefix: "pg", endpoint: "https://minio.internal:9000" },
			}),
		).toBe("s3://b/pg on minio.internal:9000");
		expect(destinationSummary({ name: "n", kind: "s3", config: { bucket: "b" } })).toBe(
			"s3://b on AWS",
		);
	});
});

describe("restoreConfirmed", () => {
	it("needs the exact database name", () => {
		expect(restoreConfirmed("orders-db", "orders-db")).toBe(true);
		expect(restoreConfirmed("orders", "orders-db")).toBe(false);
		expect(restoreConfirmed("", "")).toBe(false);
	});
});

describe("currentRestore", () => {
	const row = (over: Record<string, unknown> = {}) => ({
		id: "brn_1",
		serviceId: "svc_1",
		restoreStatus: null,
		restoreError: null,
		restoreStartedAt: null,
		restoreFinishedAt: null,
		...over,
	});
	const event = (status: "running" | "succeeded" | "failed", at: string) => ({
		kind: "restore" as const,
		runId: "brn_1",
		serviceId: "svc_1",
		status,
		error: null,
		at,
	});

	it("shows nothing for a database that was never restored", () => {
		expect(currentRestore(null, [row()])).toBeNull();
	});

	it("reconstructs a running restore from the run row after a reload", () => {
		const running = row({ restoreStatus: "running", restoreStartedAt: "2026-03-10T10:00:00.000Z" });
		expect(currentRestore(null, [running])).toMatchObject({
			kind: "restore",
			runId: "brn_1",
			status: "running",
		});
	});

	it("does not resurrect an old finished restore without an event", () => {
		const done = row({
			restoreStatus: "succeeded",
			restoreStartedAt: "2026-03-10T10:00:00.000Z",
			restoreFinishedAt: "2026-03-10T11:00:00.000Z",
		});
		expect(currentRestore(null, [done])).toBeNull();
	});

	it("ends in the outcome the row records when the finishing event was missed", () => {
		const failed = row({
			restoreStatus: "failed",
			restoreError: "disk full",
			restoreStartedAt: "2026-03-10T10:00:00.000Z",
			restoreFinishedAt: "2026-03-10T10:30:00.000Z",
		});
		expect(currentRestore(event("running", "2026-03-10T10:00:01.000Z"), [failed])).toMatchObject({
			status: "failed",
			error: "disk full",
		});
	});

	it("prefers the live event when it is as new as the row", () => {
		const done = row({
			restoreStatus: "succeeded",
			restoreStartedAt: "2026-03-10T10:00:00.000Z",
			restoreFinishedAt: "2026-03-10T10:30:00.000Z",
		});
		expect(currentRestore(event("succeeded", "2026-03-10T10:30:00.000Z"), [done])?.status).toBe(
			"succeeded",
		);
		expect(currentRestore(event("running", "2026-03-10T10:00:05.000Z"), [])?.status).toBe(
			"running",
		);
	});
});
