import { describe, expect, it } from "vitest";
import {
	ALL_PERMISSIONS,
	BUILTIN_ROLE_PERMISSIONS,
	EXEC_ARG_MAX,
	EXEC_ARGV_MAX,
	EXEC_OUTPUT_MAX_BYTES,
	EXEC_TIMEOUT_MAX_SEC,
	ExecResultSchema,
	NOTIFICATION_CHANNEL_KINDS,
	NOTIFICATION_EVENTS,
	NotificationEventSchema,
	OpSchema,
} from "../src";

const ref = {
	workloadId: "svc_1",
	orgSlug: "acme",
	projectSlug: "shop",
	environmentSlug: "prod",
	name: "web",
};

describe("workload.exec op", () => {
	const op = (over: Record<string, unknown> = {}) =>
		OpSchema.safeParse({ kind: "workload.exec", ref, command: ["ls"], timeoutSec: 30, ...over });

	it("accepts an argv with a timeout and optional env", () => {
		expect(op().success).toBe(true);
		expect(op({ env: { MODE: "nightly", _X1: "y" } }).success).toBe(true);
	});

	it("refuses empty, oversized and malformed input", () => {
		expect(op({ command: [] }).success).toBe(false);
		expect(op({ command: Array.from({ length: EXEC_ARGV_MAX + 1 }, () => "a") }).success).toBe(
			false,
		);
		expect(op({ command: ["x".repeat(EXEC_ARG_MAX + 1)] }).success).toBe(false);
		expect(op({ command: "ls -la" }).success).toBe(false);
		expect(op({ timeoutSec: 0 }).success).toBe(false);
		expect(op({ timeoutSec: EXEC_TIMEOUT_MAX_SEC + 1 }).success).toBe(false);
		expect(op({ timeoutSec: 1.5 }).success).toBe(false);
		expect(op({ env: { "BAD-NAME": "x" } }).success).toBe(false);
		expect(op({ env: { "1BAD": "x" } }).success).toBe(false);
		const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`V${i}`, "x"]));
		expect(op({ env: many }).success).toBe(false);
	});

	it("needs a valid workload reference", () => {
		expect(op({ ref: { ...ref, name: "Not A Slug" } }).success).toBe(false);
	});
});

describe("ExecResultSchema", () => {
	const result = {
		exitCode: 0,
		outputTail: "ok",
		truncated: false,
		timedOut: false,
		durationMs: 3,
	};

	it("round-trips a result and caps the output tail", () => {
		expect(ExecResultSchema.parse(result)).toEqual(result);
		expect(
			ExecResultSchema.safeParse({ ...result, outputTail: "x".repeat(EXEC_OUTPUT_MAX_BYTES + 1) })
				.success,
		).toBe(false);
		expect(ExecResultSchema.safeParse({ ...result, durationMs: -1 }).success).toBe(false);
		expect(ExecResultSchema.safeParse({ exitCode: 1 }).success).toBe(false);
	});
});

describe("notification contract", () => {
	it("lists every event and channel kind once", () => {
		expect(new Set(NOTIFICATION_EVENTS).size).toBe(NOTIFICATION_EVENTS.length);
		expect(new Set(NOTIFICATION_CHANNEL_KINDS).size).toBe(8);
		expect(NotificationEventSchema.safeParse("node.resource_threshold").success).toBe(true);
		expect(NotificationEventSchema.safeParse("deployment.started").success).toBe(false);
	});
});

describe("notification and schedule permissions", () => {
	it("exist as permissions", () => {
		for (const p of [
			"notification:read",
			"notification:create",
			"notification:update",
			"notification:delete",
			"notification:test",
			"schedule:read",
			"schedule:create",
			"schedule:update",
			"schedule:delete",
			"schedule:run",
		] as const) {
			expect(ALL_PERMISSIONS).toContain(p);
		}
	});

	it("gives viewers read, developers schedules but not notification management, admins and owners everything", () => {
		const has = (
			role: keyof typeof BUILTIN_ROLE_PERMISSIONS,
			p: (typeof ALL_PERMISSIONS)[number],
		) => BUILTIN_ROLE_PERMISSIONS[role].includes(p);
		expect(has("viewer", "notification:read")).toBe(true);
		expect(has("viewer", "schedule:read")).toBe(true);
		expect(has("viewer", "schedule:run")).toBe(false);
		expect(has("viewer", "notification:create")).toBe(false);
		expect(has("developer", "notification:read")).toBe(true);
		for (const p of [
			"notification:create",
			"notification:update",
			"notification:delete",
			"notification:test",
		] as const) {
			expect(has("developer", p)).toBe(false);
			expect(has("admin", p)).toBe(true);
			expect(has("owner", p)).toBe(true);
		}
		for (const p of [
			"schedule:create",
			"schedule:update",
			"schedule:delete",
			"schedule:run",
		] as const) {
			expect(has("developer", p)).toBe(true);
			expect(has("admin", p)).toBe(true);
		}
	});
});
