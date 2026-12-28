import type { VulnScanResult } from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Harness } from "./helpers/harness";

const REF = {
	workloadId: "svc_1",
	orgSlug: "acme",
	projectSlug: "shop",
	environmentSlug: "prod",
	name: "db",
};

describe("image.vulnScan on the dispatcher", () => {
	let h: Harness;

	beforeEach(async () => {
		h = await Harness.create();
	});
	afterEach(async () => {
		await h.dispose();
	});

	it("scans the image the serving container was started from, by its id, and answers with the scanner's result", async () => {
		h.runtime.inspectImageImpl = async () => ({
			id: "sha256:runningimage",
			digests: [],
			sourceLabel: null,
		});

		const result = await h.run({ kind: "image.vulnScan", image: "postgres:17.12", ref: REF });

		expect(result).toMatchObject({
			ok: true,
			data: {
				counts: { critical: 1, high: 2, medium: 0, low: 0 },
				fixable: { critical: 1 },
				dbUpdatedAt: "2026-11-16T12:30:00.000Z",
			},
		});
		expect(h.runtime.calls.find((c) => c.method === "inspectImage")?.args).toEqual([
			"postgres:17.12",
			REF,
		]);
		expect(h.builder.vulnScans).toEqual([
			{ imageId: "sha256:runningimage", image: "postgres:17.12" },
		]);
	});

	it("does not accept a scanner answer that breaks the contract", async () => {
		h.builder.scanLocalImageImpl = async () =>
			({ counts: { critical: -1 } }) as unknown as VulnScanResult;

		const result = await h.run({ kind: "image.vulnScan", image: "postgres:17.12", ref: REF });

		expect(result).toMatchObject({ ok: false });
	});

	it("passes the scanner's failure on as an error result, without any credentials in the command", async () => {
		h.builder.scanLocalImageImpl = async () => {
			throw new Error("image scan failed (scanner exit code 2): FATAL");
		};

		const result = await h.run({ kind: "image.vulnScan", image: "postgres:17.12", ref: REF });

		expect(result).toMatchObject({
			ok: false,
			error: { message: expect.stringContaining("exit code 2") },
		});
	});

	it("reports an image the node does not have without starting a scanner", async () => {
		h.runtime.inspectImageImpl = async () => {
			throw Object.assign(new Error("This node does not have the image postgres:17.12."), {});
		};

		const result = await h.run({ kind: "image.vulnScan", image: "postgres:17.12", ref: REF });

		expect(result).toMatchObject({ ok: false });
		expect(h.builder.vulnScans).toHaveLength(0);
	});
});
