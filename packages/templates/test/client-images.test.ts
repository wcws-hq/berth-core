import { describe, expect, it } from "vitest";
import {
	DETECT_IMAGE,
	databaseCatalog,
	databaseClientImage,
	databaseProbeImage,
} from "../src/index";

const engines = Object.keys(databaseCatalog) as Array<keyof typeof databaseCatalog>;
const DIGEST = /@sha256:[0-9a-f]{64}$/;

describe("database client images", () => {
	it("has a digest-pinned client image for every version Berth can create", () => {
		for (const engine of engines) {
			for (const { version } of databaseCatalog[engine].versions) {
				const image = databaseClientImage(engine, version);
				expect(image, `${engine} ${version}`).toMatch(DIGEST);
			}
		}
	});

	it("matches the target's engine image tag, so the tools are never older than the server", () => {
		for (const engine of engines) {
			if (engine === "redis") continue;
			for (const { version, image } of databaseCatalog[engine].versions) {
				expect(databaseClientImage(engine, version)?.split("@")[0], `${engine} ${version}`).toBe(
					image,
				);
			}
		}
	});

	it("runs the Redis copy in the Node image, the same one that detects engines", () => {
		for (const { version } of databaseCatalog.redis.versions) {
			expect(databaseClientImage("redis", version)).toBe(DETECT_IMAGE);
		}
		expect(DETECT_IMAGE).toMatch(/^node:\d+-alpine@sha256:/);
	});

	it("has none for a version Berth does not offer", () => {
		expect(databaseClientImage("postgres", "9.6")).toBeNull();
		expect(databaseClientImage("mysql", "5.7")).toBeNull();
	});

	it("probes a source with the newest tools of its engine", () => {
		for (const engine of engines) {
			const newest = databaseCatalog[engine].versions[0]?.version ?? "";
			expect(databaseProbeImage(engine)).toBe(databaseClientImage(engine, newest));
		}
	});
});
