import type { Op, ScanResult, VulnScanResult } from "@wcws/shared";
import type { UploadFetcher } from "./upload";

type BuildRunOp = Extract<Op, { kind: "build.run" }>;
type ImageScanOp = Extract<Op, { kind: "image.scan" }>;
type BuildOutput = { imageRef: string; digest: string; sizeBytes: number };

/** The slice of @wcws/builder the agent uses. Injected so tests never need a container engine. */
export type Builder = {
	runBuild(
		op: BuildRunOp,
		hooks: { onLog(line: string): void; signal: AbortSignal; provideUpload?: UploadFetcher },
	): Promise<BuildOutput>;
	scanImage(op: ImageScanOp): Promise<ScanResult>;
	/** Scans an image of this node's engine, by its engine id, for known vulnerabilities. `image` is for logs. */
	scanLocalImage(imageId: string, image: string): Promise<VulnScanResult>;
};

/** Loaded on first use: agents without the build capability never pay for it. */
export async function loadBuilder(): Promise<Builder> {
	const { runBuild, scanImage, scanLocalImage } = await import("@wcws/builder");
	return { runBuild, scanImage, scanLocalImage };
}
