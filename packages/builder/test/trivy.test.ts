import { ScanResultSchema } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { DOCKER_DESKTOP_HOST, parseTrivyReport, scanTarget, TRIVY_IMAGE } from "../src/trivy";

function vuln(id: string, pkg: string, severity: string, fixed?: string, installed = "1.0.0") {
	return {
		VulnerabilityID: id,
		PkgName: pkg,
		InstalledVersion: installed,
		...(fixed ? { FixedVersion: fixed } : {}),
		Severity: severity,
		Title: "ignored",
	};
}

describe("parseTrivyReport", () => {
	it("counts per severity and orders findings by severity, then fix availability", () => {
		const report = {
			SchemaVersion: 2,
			Results: [
				{
					Target: "alpine",
					Vulnerabilities: [
						vuln("CVE-2024-0003", "busybox", "LOW", "1.2"),
						vuln("CVE-2024-0002", "openssl", "HIGH"),
						vuln("CVE-2024-0001", "openssl", "CRITICAL", "3.0.1"),
						vuln("CVE-2024-0004", "zlib", "HIGH", "1.3"),
						vuln("CVE-2024-0005", "curl", "MEDIUM"),
						vuln("CVE-2024-0006", "curl", "UNKNOWN"),
					],
				},
			],
		};
		const result = parseTrivyReport(JSON.stringify(report));
		expect(result).toMatchObject({ critical: 1, high: 2, medium: 1, low: 1 });
		expect(result.top.map((t) => t.id)).toEqual([
			"CVE-2024-0001",
			"CVE-2024-0004",
			"CVE-2024-0002",
			"CVE-2024-0005",
			"CVE-2024-0003",
		]);
		expect(result.top[0]).toEqual({
			id: "CVE-2024-0001",
			pkg: "openssl",
			severity: "critical",
			fixedVersion: "3.0.1",
		});
		expect(result.top[2]).not.toHaveProperty("fixedVersion");
		expect(ScanResultSchema.safeParse(result).success).toBe(true);
	});

	it("deduplicates the same vulnerability reported for several targets", () => {
		const report = {
			Results: [
				{ Vulnerabilities: [vuln("CVE-1", "libc", "HIGH", "2")] },
				{
					Vulnerabilities: [
						vuln("CVE-1", "libc", "HIGH", "2"),
						vuln("CVE-1", "libc", "HIGH", "2", "0.9"),
					],
				},
			],
		};
		const result = parseTrivyReport(JSON.stringify(report));
		expect(result.high).toBe(2); // same id+pkg at a different installed version is a distinct finding
		expect(result.top).toHaveLength(2);
	});

	it("caps the finding list at 50 while counting everything", () => {
		const vulnerabilities = Array.from({ length: 80 }, (_, i) =>
			vuln(`CVE-2024-${String(i).padStart(4, "0")}`, `pkg${i}`, i < 10 ? "CRITICAL" : "MEDIUM"),
		);
		const result = parseTrivyReport(
			JSON.stringify({ Results: [{ Vulnerabilities: vulnerabilities }] }),
		);
		expect(result.critical).toBe(10);
		expect(result.medium).toBe(70);
		expect(result.top).toHaveLength(50);
		expect(result.top.slice(0, 10).every((t) => t.severity === "critical")).toBe(true);
	});

	it.each([
		["no results key", {}],
		["null results", { Results: null }],
		["results without vulnerabilities", { Results: [{ Target: "x" }, { Vulnerabilities: null }] }],
	])("returns zero counts for %s", (_name, report) => {
		expect(parseTrivyReport(JSON.stringify(report))).toEqual({
			critical: 0,
			high: 0,
			medium: 0,
			low: 0,
			top: [],
		});
	});

	it("rejects output that is not a Trivy report", () => {
		expect(() => parseTrivyReport("not json")).toThrow(/not valid JSON/);
		expect(() => parseTrivyReport("")).toThrow(/not valid JSON/);
		expect(() => parseTrivyReport(JSON.stringify({ Results: "oops" }))).toThrow(
			/unexpected report format/,
		);
		expect(() =>
			parseTrivyReport(JSON.stringify({ Results: [{ Vulnerabilities: [{ PkgName: "x" }] }] })),
		).toThrow(/unexpected report format/);
		expect(() => parseTrivyReport("[]")).toThrow(/unexpected report format/);
	});
});

describe("scanTarget", () => {
	it("rewrites loopback registries to the Docker Desktop host alias and marks them plain http", () => {
		const digest = `sha256:${"b".repeat(64)}`;
		expect(scanTarget(`localhost:5001/wcws/app@${digest}`)).toEqual({
			reference: `${DOCKER_DESKTOP_HOST}:5001/wcws/app@${digest}`,
			plainHttp: true,
		});
		expect(scanTarget("127.0.0.1:5001/wcws/app:rev1")).toEqual({
			reference: `${DOCKER_DESKTOP_HOST}:5001/wcws/app:rev1`,
			plainHttp: true,
		});
		expect(scanTarget("localhost/app:1")).toEqual({
			reference: `${DOCKER_DESKTOP_HOST}/app:1`,
			plainHttp: true,
		});
	});

	it("leaves remote registries untouched", () => {
		for (const image of [
			"ghcr.io/acme/app:1",
			`registry.example.com:8443/a/b@sha256:${"c".repeat(64)}`,
			"alpine:3.20",
		]) {
			expect(scanTarget(image)).toEqual({ reference: image, plainHttp: false });
		}
		expect(scanTarget("localhost.example.com/app:1").plainHttp).toBe(false);
	});

	it("pins the scanner image by digest", () => {
		expect(TRIVY_IMAGE).toMatch(/^aquasec\/trivy@sha256:[a-f0-9]{64}$/);
	});
});
