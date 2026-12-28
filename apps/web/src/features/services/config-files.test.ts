import { CONFIG_MOUNTS_MAX_BYTES } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	byteLength,
	configBytes,
	configMountIssues,
	filePathOf,
	formatKiB,
	isForbiddenMountPath,
} from "./config-files";
import { buildSpec, type ConfigFileRow, defaultSpecForm, newRid, type SpecForm } from "./spec-form";

const file = (name: string, content = ""): ConfigFileRow => ({
	rid: newRid(),
	name,
	content,
	secret: false,
	secretName: "",
	stored: false,
});

const mount = (mountPath: string, ...files: ConfigFileRow[]) => ({
	rid: newRid(),
	mountPath,
	files,
});

function form(over: Partial<SpecForm>): SpecForm {
	return { ...defaultSpecForm("nod_dev"), image: "nginx:1.27", ...over };
}

describe("mount paths", () => {
	it("flags the engine socket and kernel directories, including their children", () => {
		for (const p of [
			"/var/run",
			"/var/run/docker",
			"/run",
			"/proc/self",
			"/sys",
			"/dev/shm",
			"/boot",
		]) {
			expect(isForbiddenMountPath(p)).toBe(true);
		}
		for (const p of ["/etc/nginx", "/var/running", "/runtime", "/devices"]) {
			expect(isForbiddenMountPath(p)).toBe(false);
		}
	});

	it("reports a forbidden path on the mount path field", () => {
		const issues = configMountIssues(
			form({ configMounts: [mount("/var/run/docker", file("a", "x"))] }),
		);
		expect(issues).toMatchObject([{ path: "configMounts.0.mountPath", severity: "error" }]);
	});

	it("reports mounts that overlap a volume or each other", () => {
		const issues = configMountIssues(
			form({
				volumes: [{ rid: newRid(), name: "data", mountPath: "/var/lib/app", sizeGiB: "1" }],
				configMounts: [
					mount("/var/lib/app/conf", file("a", "x")),
					mount("/etc/app", file("b", "x")),
					mount("/etc/app/extra", file("c", "x")),
				],
			}),
		);
		expect(issues.map((i) => i.path)).toEqual([
			"configMounts.0.mountPath",
			"configMounts.2.mountPath",
		]);
		expect(issues[0]?.message).toMatch(/volume data/);
		expect(issues[1]?.message).toMatch(/config mount 2/);
	});
});

describe("file names", () => {
	it("accepts flat names and rejects paths, blanks and dot names", () => {
		const bad = (name: string) =>
			configMountIssues(form({ configMounts: [mount("/etc/app", file(name, "x"))] })).map(
				(i) => i.path,
			);
		expect(bad("app.conf")).toEqual([]);
		expect(bad("my-file_1")).toEqual([]);
		expect(bad("sub/app.conf")).toEqual(["configMounts.0.files.0.name"]);
		expect(bad("")).toEqual(["configMounts.0.files.0.name"]);
		expect(bad("..")).toEqual(["configMounts.0.files.0.name"]);
		expect(bad("a b")).toEqual(["configMounts.0.files.0.name"]);
	});

	it("shows one message per field, not the schema's and ours", () => {
		const built = buildSpec(form({ configMounts: [mount("/etc/app", file("a/b", "x"))] }));
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues.filter((i) => i.path === "configMounts.0.files.0.name")).toHaveLength(1);
	});

	it("builds the container path of a file", () => {
		expect(filePathOf("/etc/app", "a.conf")).toBe("/etc/app/a.conf");
		expect(filePathOf("/etc/app/", "a.conf")).toBe("/etc/app/a.conf");
		expect(filePathOf("/", "a.conf")).toBe("/a.conf");
	});
});

describe("size", () => {
	it("counts bytes, not characters", () => {
		expect(byteLength("é")).toBe(2);
		expect(
			configBytes(form({ configMounts: [mount("/a", file("x", "é"), file("y", "ab"))] })),
		).toBe(4);
	});

	it("flags the total once it passes 256 KiB", () => {
		const big = "x".repeat(CONFIG_MOUNTS_MAX_BYTES / 2 + 1);
		const issues = configMountIssues(
			form({
				configMounts: [mount("/etc/a", file("one", big)), mount("/etc/b", file("two", big))],
			}),
		);
		expect(issues.find((i) => i.path === "configMounts")?.message).toMatch(
			/over the limit of 256 KiB/,
		);
	});

	it("formats bytes and KiB for the meter", () => {
		expect(formatKiB(0)).toBe("0 B");
		expect(formatKiB(312)).toBe("312 B");
		expect(formatKiB(1536)).toBe("1.5 KiB");
		expect(formatKiB(262144)).toBe("256 KiB");
	});
});
