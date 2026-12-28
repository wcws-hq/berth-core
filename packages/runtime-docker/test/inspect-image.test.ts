import { LABELS } from "@wcws/runtime";
import { isAppError, type WorkloadRef } from "@wcws/shared";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { DockerRuntime } from "../src/runtime";

const OLD = `sha256:${"a".repeat(64)}`;
const NEW = `sha256:${"b".repeat(64)}`;
const REF: WorkloadRef = {
	workloadId: "svc_1",
	orgSlug: "acme",
	projectSlug: "shop",
	environmentSlug: "prod",
	name: "db",
};

type FakeImage = { RepoDigests?: string[]; Config?: { Labels?: Record<string, string> } };

/**
 * An engine with named images (a tag points at one image, an image id at another) and at most one container of the
 * workload, started from `containerImageId`.
 */
function fakeEngine(opts: {
	images: Record<string, FakeImage>;
	container?: { imageId: string; running: boolean };
}) {
	const inspected: string[] = [];
	const docker = {
		getImage: (nameOrId: string) => ({
			inspect: async () => {
				inspected.push(nameOrId);
				const image = opts.images[nameOrId];
				if (!image) throw Object.assign(new Error("no such image"), { statusCode: 404 });
				return {
					Id: nameOrId.startsWith("sha256:") ? nameOrId : `sha256:id-of-${nameOrId}`,
					...image,
				};
			},
		}),
		listContainers: async () =>
			opts.container
				? [
						{
							Id: "ctr_1",
							Names: ["/db"],
							State: opts.container.running ? "running" : "exited",
							Status: "",
							Created: 1,
							ImageID: opts.container.imageId,
							Labels: { [LABELS.revision]: "rev1" },
						},
					]
				: [],
		getContainer: () => ({
			inspect: async () => ({
				State: {
					Status: opts.container?.running ? "running" : "exited",
					Running: opts.container?.running ?? false,
					Restarting: false,
					ExitCode: 0,
					OOMKilled: false,
				},
			}),
		}),
	} as unknown as Docker;
	return { inspected, runtime: new DockerRuntime({ dataDir: "/nonexistent-wcws-test", docker }) };
}

describe("inspectImage", () => {
	it("describes the image the serving container runs, not the one the tag points at now", async () => {
		// Another service pulled postgres:17.12 since, so the tag moved on while this container kept its image.
		const { runtime, inspected } = fakeEngine({
			images: {
				"sha256:running": { RepoDigests: [`postgres@${OLD}`] },
				"postgres:17.12": { RepoDigests: [`postgres@${NEW}`] },
			},
			container: { imageId: "sha256:running", running: true },
		});

		const info = await runtime.inspectImage("postgres:17.12", REF);

		expect(info).toMatchObject({ id: "sha256:running", digests: [OLD] });
		expect(inspected).toEqual(["sha256:running"]);
	});

	it("uses the node's copy of the tag when no workload is named or none is running", async () => {
		const images = { "postgres:17.12": { RepoDigests: [`postgres@${NEW}`] } };
		const stopped = fakeEngine({
			images,
			container: { imageId: "sha256:gone", running: false },
		});

		expect((await stopped.runtime.inspectImage("postgres:17.12", REF)).digests).toEqual([NEW]);
		expect((await fakeEngine({ images }).runtime.inspectImage("postgres:17.12")).digests).toEqual([
			NEW,
		]);
	});

	it("asks for the latest tag when the reference has none, never for every tag", async () => {
		const { runtime, inspected } = fakeEngine({
			images: { "redis:latest": { RepoDigests: [`redis@${NEW}`] } },
		});

		await runtime.inspectImage("redis");

		expect(inspected).toEqual(["redis:latest"]);
	});

	it("keeps each digest once, drops entries that are not sha256 digests and reads the source label", async () => {
		const { runtime } = fakeEngine({
			images: {
				"ghcr.io/acme/web:1": {
					RepoDigests: [
						`ghcr.io/acme/web@${NEW}`,
						`mirror.example/acme/web@${NEW}`,
						"garbage",
						`x@sha256:short`,
					],
					Config: { Labels: { "org.opencontainers.image.source": "https://github.com/acme/web" } },
				},
			},
		});

		expect(await runtime.inspectImage("ghcr.io/acme/web:1")).toEqual({
			id: "sha256:id-of-ghcr.io/acme/web:1",
			digests: [NEW],
			sourceLabel: "https://github.com/acme/web",
		});
	});

	it("reports an image that was built or loaded here as one without digests", async () => {
		const { runtime } = fakeEngine({ images: { "acme/web:1": { RepoDigests: [] } } });

		expect(await runtime.inspectImage("acme/web:1")).toEqual({
			id: "sha256:id-of-acme/web:1",
			digests: [],
			sourceLabel: null,
		});
	});

	it("says so when the node does not have the image", async () => {
		const { runtime } = fakeEngine({ images: {} });

		const err = await runtime.inspectImage("postgres:17.12").then(
			() => undefined,
			(e: unknown) => e,
		);

		if (!isAppError(err)) throw new Error(`expected an error, got ${String(err)}`);
		expect(err.code).toBe("NOT_FOUND");
		expect(err.message).toMatch(/does not have the image postgres:17.12/);
	});
});
