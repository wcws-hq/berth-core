import { describe, expect, it } from "vitest";
import { explainTarFailure, tarCreateArgv, tarExtractArgv } from "../src/volumes";

describe("kubernetes volume archives", () => {
	it("runs tar directly with an argv, no shell", () => {
		expect(tarCreateArgv("/data")).toEqual(["tar", "-cf", "-", "-C", "/data", "."]);
		expect(tarExtractArgv("/data")).toEqual(["tar", "-xf", "-", "-C", "/data"]);
	});

	it("says clearly when the image has no tar", () => {
		for (const failure of [
			{ exitCode: 127 },
			{ cause: new Error('exec: "tar": executable file not found in $PATH') },
		]) {
			expect(explainTarFailure("uploads", failure).message).toMatch(/no tar/);
		}
	});

	it("reports other tar failures with the exit code and a stderr tail", () => {
		const e = explainTarFailure("uploads", { exitCode: 2, stderr: "tar: short read" });
		expect(e.message).toContain("exited with code 2");
		expect(e.message).toContain("short read");
	});
});
