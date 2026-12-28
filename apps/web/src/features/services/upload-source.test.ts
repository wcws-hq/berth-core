import { describe, expect, it } from "vitest";
import {
	buildSpec,
	defaultSpecForm,
	type SpecForm,
	specToForm,
	suggestServiceName,
} from "./spec-form";

const form = (over: Partial<SpecForm> = {}): SpecForm => ({
	...defaultSpecForm("nod_dev"),
	sourceType: "upload",
	uploadId: "upl_1",
	...over,
});

describe("upload source in the spec form", () => {
	it("builds an upload source with the root directory and build options", () => {
		const built = buildSpec(form({ rootDir: "app", buildType: "static", publishDir: "dist" }));
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec.source).toEqual({
			type: "upload",
			uploadId: "upl_1",
			rootDir: "app",
			build: { type: "static", publishDir: "dist" },
		});
	});

	it("maps a Dockerfile build with its path, target and arguments", () => {
		const built = buildSpec(
			form({
				buildType: "dockerfile",
				dockerfilePath: "docker/Dockerfile",
				buildTarget: "production",
				buildArgs: [{ rid: "r1", key: "NODE_VERSION", value: "22" }],
			}),
		);
		expect(built.ok && built.spec.source).toEqual({
			type: "upload",
			uploadId: "upl_1",
			rootDir: ".",
			build: {
				type: "dockerfile",
				dockerfilePath: "docker/Dockerfile",
				target: "production",
				args: { NODE_VERSION: "22" },
			},
		});
	});

	it("asks for an archive when none was uploaded", () => {
		const built = buildSpec(form({ uploadId: "" }));
		expect(built.ok).toBe(false);
		if (!built.ok) expect(built.issues.map((i) => i.path)).toContain("source.uploadId");
	});

	it("refuses a root directory outside the archive", () => {
		const built = buildSpec(form({ rootDir: "../etc" }));
		expect(built.ok).toBe(false);
		if (!built.ok) expect(built.issues.map((i) => i.path)).toContain("source.rootDir");
	});

	it("round-trips a stored upload spec through the form", () => {
		const built = buildSpec(form({ rootDir: "site", buildType: "nixpacks" }));
		if (!built.ok) throw new Error("expected a valid spec");
		const back = specToForm(built.spec);
		expect(back).toMatchObject({
			sourceType: "upload",
			uploadId: "upl_1",
			rootDir: "site",
			buildType: "nixpacks",
		});
		const again = buildSpec(back);
		expect(again.ok && again.spec.source).toEqual(built.spec.source);
	});

	it("suggests a service name from the archive name", () => {
		expect(
			suggestServiceName({
				sourceType: "upload",
				image: "",
				repoUrl: "",
				uploadFilename: "Storefront Site.tar.gz",
			}),
		).toBe("storefront-site");
		expect(suggestServiceName({ sourceType: "upload", image: "", repoUrl: "" })).toBe("");
	});
});
