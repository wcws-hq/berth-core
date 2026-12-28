import { UPLOAD_MAX_BYTES, type UploadSummary } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { defaultSpecForm } from "@/features/services/spec-form";
import {
	applyUploadToForm,
	checkArchiveFile,
	deleteGuard,
	IDLE_UPLOAD,
	previewSummary,
	suggestedBuildType,
	type UploadState,
	uploadErrorMessage,
	uploadLabel,
	uploadPercent,
	uploadReducer,
} from "./upload-model";

const summary = (over: Partial<UploadSummary> = {}): UploadSummary => ({
	uploadId: "upl_1",
	sha256: "a".repeat(64),
	size: 2048,
	entries: 5,
	format: "zip",
	preview: [
		{ path: "site", size: 0, dir: true },
		{ path: "site/index.html", size: 120, dir: false },
	],
	detected: { dockerfile: false, packageJson: false, indexHtml: true, rootDir: "site" },
	...over,
});

describe("archive file check", () => {
	it("accepts zip, tar.gz and tgz within the limit", () => {
		for (const name of ["app.zip", "APP.ZIP", "app.tar.gz", "app.tgz"]) {
			expect(checkArchiveFile({ name, size: 1024 })).toBeNull();
		}
	});

	it("rejects other types, empty files and oversized ones with the reason", () => {
		expect(checkArchiveFile({ name: "app.rar", size: 10 })).toBe(
			"Only .zip and .tar.gz archives are accepted.",
		);
		expect(checkArchiveFile({ name: "app.zip", size: 0 })).toBe("The file is empty.");
		expect(checkArchiveFile({ name: "app.zip", size: UPLOAD_MAX_BYTES + 1 })).toBe(
			"The archive is larger than 200 MiB.",
		);
		expect(checkArchiveFile({ name: "app.zip", size: UPLOAD_MAX_BYTES })).toBeNull();
	});
});

describe("upload progress state", () => {
	const started = uploadReducer(IDLE_UPLOAD, { type: "start", fileName: "app.zip", total: 1000 });

	it("starts at zero and reports the share sent", () => {
		expect(started).toEqual({
			phase: "uploading",
			fileName: "app.zip",
			loaded: 0,
			total: 1000,
			checking: false,
		});
		const half = uploadReducer(started, { type: "progress", loaded: 500, total: 1000 });
		expect(uploadPercent(half)).toBe(50);
		expect(uploadLabel(half)).toBe("0.0 of 0.0 MiB");
	});

	it("never goes backwards and never past the total", () => {
		const a = uploadReducer(started, { type: "progress", loaded: 700, total: 1000 });
		const b = uploadReducer(a, { type: "progress", loaded: 300, total: 1000 });
		expect(b).toMatchObject({ loaded: 700 });
		const c = uploadReducer(b, { type: "progress", loaded: 5000, total: 1000 });
		expect(c).toMatchObject({ loaded: 1000 });
	});

	it("holds at 99 percent while the server checks the archive", () => {
		const sent = uploadReducer(started, { type: "progress", loaded: 1000, total: 1000 });
		expect(sent).toMatchObject({ checking: true });
		expect(uploadPercent(sent)).toBe(99);
		expect(uploadLabel(sent)).toBe("Checking the archive");
	});

	it("finishes with the summary and ignores late progress events", () => {
		const done = uploadReducer(started, { type: "succeed", summary: summary() });
		expect(done).toMatchObject({ phase: "done", fileName: "app.zip" });
		expect(uploadPercent(done)).toBe(100);
		expect(uploadReducer(done, { type: "progress", loaded: 1, total: 1000 })).toBe(done);
	});

	it("keeps the file name and the API's reason on failure, and resets", () => {
		const failed = uploadReducer(started, { type: "fail", message: "Archive contains a symlink." });
		expect(failed).toEqual({
			phase: "failed",
			fileName: "app.zip",
			message: "Archive contains a symlink.",
		});
		expect(uploadPercent(failed)).toBe(0);
		expect(uploadReducer(failed, { type: "reset" })).toEqual(IDLE_UPLOAD);
	});

	it("labels nothing outside an upload", () => {
		const idle: UploadState = IDLE_UPLOAD;
		expect(uploadLabel(idle)).toBe("");
	});
});

describe("upload error text", () => {
	it("shows the API's reason when it sent one", () => {
		expect(uploadErrorMessage(400, { error: "The archive contains a path outside itself." })).toBe(
			"The archive contains a path outside itself.",
		);
	});

	it("falls back to a message for the status", () => {
		expect(uploadErrorMessage(413, null)).toBe("The archive is larger than 200 MiB.");
		expect(uploadErrorMessage(429, "nope")).toBe("Too many uploads. Wait a moment and try again.");
		expect(uploadErrorMessage(401, {})).toMatch(/Sign in again/);
		expect(uploadErrorMessage(0, null)).toMatch(/did not reach the server/);
		expect(uploadErrorMessage(500, { error: "  " })).toBe("The upload failed.");
	});
});

describe("mapping an upload to the form", () => {
	it("picks a build type from what was found", () => {
		const found = { dockerfile: false, packageJson: false, indexHtml: false, rootDir: null };
		expect(suggestedBuildType({ ...found, dockerfile: true, packageJson: true })).toBe(
			"dockerfile",
		);
		expect(suggestedBuildType({ ...found, packageJson: true, indexHtml: true })).toBe("nixpacks");
		expect(suggestedBuildType({ ...found, indexHtml: true })).toBe("static");
		expect(suggestedBuildType(found)).toBe("dockerfile");
	});

	it("sets the archive, the detected root and a fitting build on a first upload", () => {
		const next = applyUploadToForm(defaultSpecForm("nod_1"), summary(), "site.zip", {
			keepBuild: false,
		});
		expect(next).toMatchObject({
			sourceType: "upload",
			uploadId: "upl_1",
			uploadFilename: "site.zip",
			rootDir: "site",
			buildType: "static",
		});
	});

	it("keeps the build options the user chose when an archive is replaced", () => {
		const base = { ...defaultSpecForm("nod_1"), rootDir: "app", buildType: "nixpacks" as const };
		const next = applyUploadToForm(base, summary(), "v2.zip", { keepBuild: true });
		expect(next).toMatchObject({ uploadId: "upl_1", rootDir: "app", buildType: "nixpacks" });
	});

	it("summarizes the preview and how many entries it leaves out", () => {
		expect(previewSummary(summary({ entries: 40 }))).toEqual({ files: 1, folders: 1, hidden: 38 });
		expect(previewSummary(summary({ entries: 2 }))).toEqual({ files: 1, folders: 1, hidden: 0 });
	});
});

describe("delete guard", () => {
	it("allows deleting an archive nothing uses", () => {
		expect(deleteGuard({ inUse: false, usedBy: [] })).toBeNull();
	});

	it("names the services that build from the archive", () => {
		expect(
			deleteGuard({ inUse: true, usedBy: [{ serviceName: "shop" }, { serviceName: "blog" }] }),
		).toBe("This archive is the source of shop, blog. Upload another source for it first.");
	});

	it("explains an archive that is only being built right now", () => {
		expect(deleteGuard({ inUse: true, usedBy: [] })).toBe(
			"A deployment is building from this archive right now.",
		);
	});
});
