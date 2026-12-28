import { AppError } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";

type Stream = AsyncIterable<unknown>;

/** Subscriptions run lazily: the first `next()` executes the procedure body. */
async function nextCode(open: () => Promise<Stream>): Promise<string> {
	try {
		const iterator = (await open())[Symbol.asyncIterator]();
		// A healthy stream has nothing to say yet, so do not wait for data.
		await Promise.race([iterator.next(), new Promise((resolve) => setTimeout(resolve, 150))]);
		await iterator.return?.();
		return "OK";
	} catch (e) {
		return (e as { code?: string }).code ?? String(e);
	}
}

describe("service.logs subscription", () => {
	let h: Harness;
	let owner: Actor;
	let viewer: Actor;
	let outsider: Actor;
	let serviceId: string;
	let nodeId: string;
	const hub = new FakeHub();

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Service logs");
		owner = await h.addUser(orgId, "owner");
		viewer = await h.addUser(orgId, "viewer");
		outsider = await h.addUser(await h.createOrg("Elsewhere logs"), "owner", "outsider");
		nodeId = await h.addNode(orgId);
		hub.setOnline(nodeId);
		installHub(hub);
		const project = await owner.caller.project.create({ name: "Storefront" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		serviceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(nodeId),
			})
		).id;
	});
	afterAll(async () => {
		installHub(null);
		await h.close();
	});

	it("opens a log stream for the service's workload and yields chunks with a sequence", async () => {
		const stream = await owner.caller.service.logs({ id: serviceId, tail: 50, follow: true });
		const iterator = stream[Symbol.asyncIterator]();
		const first = iterator.next();
		await expect.poll(() => hub.streams.length).toBe(1);
		const opened = hub.streams[0];
		expect(opened?.nodeId).toBe(nodeId);
		expect(opened?.op).toMatchObject({
			kind: "stream.logs",
			tail: 50,
			follow: true,
			ref: { workloadId: serviceId, name: "web", orgSlug: expect.any(String) },
		});
		opened?.push("stdout", "listening on :80\n");
		opened?.push("stderr", "warning: slow\n");
		expect((await first).value).toEqual({ channel: "stdout", data: "listening on :80\n", seq: 0 });
		expect((await iterator.next()).value).toEqual({
			channel: "stderr",
			data: "warning: slow\n",
			seq: 1,
		});
		await iterator.return?.();
		expect(opened?.closed).toBe(true);
	});

	it("ends when the node closes the stream, after delivering what was buffered", async () => {
		const before = hub.streams.length;
		const stream = await owner.caller.service.logs({ id: serviceId });
		const iterator = stream[Symbol.asyncIterator]();
		const first = iterator.next();
		await expect.poll(() => hub.streams.length).toBe(before + 1);
		const opened = hub.streams[before];
		opened?.push("stdout", "last line\n");
		opened?.end("container stopped");
		expect((await first).value).toMatchObject({ data: "last line\n" });
		expect((await iterator.next()).done).toBe(true);
	});

	it("is permission-gated and organization-scoped", async () => {
		expect(await nextCode(() => viewer.caller.service.logs({ id: serviceId }))).toBe("FORBIDDEN");
		expect(await nextCode(() => outsider.caller.service.logs({ id: serviceId }))).toBe("NOT_FOUND");
		expect(await nextCode(() => owner.caller.service.logs({ id: serviceId, tail: 99999 }))).toBe(
			"BAD_REQUEST",
		);
	});

	it("fails clearly when the node is offline", async () => {
		hub.setOnline(nodeId, false);
		expect(await nextCode(() => owner.caller.service.logs({ id: serviceId }))).toBe(
			"AGENT_OFFLINE",
		);
		hub.setOnline(nodeId);
	});

	it("asks the node for engine timestamps, one container and a start time, and nothing else by default", async () => {
		const before = hub.streams.length;
		const plain = await owner.caller.service.logs({ id: serviceId });
		const first = plain[Symbol.asyncIterator]();
		const firstRead = first.next();
		await expect.poll(() => hub.streams.length).toBe(before + 1);
		const plainOp = hub.streams[before]?.op;
		expect(plainOp).toMatchObject({ kind: "stream.logs", timestamps: true });
		expect(plainOp).not.toHaveProperty("containerId");
		expect(plainOp).not.toHaveProperty("since");
		hub.streams[before]?.end("done");
		await firstRead;
		await first.return?.();

		const now = Math.floor(Date.now() / 1000);
		const picked = await owner.caller.service.logs({
			id: serviceId,
			containerId: "c0ffee",
			range: "1h",
		});
		const second = picked[Symbol.asyncIterator]();
		const secondRead = second.next();
		await expect.poll(() => hub.streams.length).toBe(before + 2);
		const op = hub.streams[before + 1]?.op;
		expect(op).toMatchObject({ containerId: "c0ffee", timestamps: true });
		const since = op && "since" in op ? op.since : undefined;
		expect(since).toBeGreaterThanOrEqual(now - 3600 - 2);
		expect(since).toBeLessThanOrEqual(now - 3600 + 2);
		hub.streams[before + 1]?.end("done");
		await secondRead;
		await second.return?.();
		expect(
			await nextCode(() => owner.caller.service.logs({ id: serviceId, range: "7d" as never })),
		).toBe("BAD_REQUEST");
	});

	describe("service.containers", () => {
		const container = {
			id: "a".repeat(64),
			name: "web-1",
			state: "running",
			status: "Up 4 days",
			createdAt: "2026-11-12T10:00:00.000Z",
			replica: 0,
			group: "current",
		};

		it("lists the containers the node reports", async () => {
			hub.handle("workload.containers", async () => ({ containers: [container] }));
			const out = await owner.caller.service.containers({ id: serviceId });
			expect(out).toEqual({ containers: [container], supported: true });
			expect(hub.calls.at(-1)?.op).toMatchObject({
				kind: "workload.containers",
				ref: { workloadId: serviceId, name: "web" },
			});
		});

		it("says unsupported for an older agent that refuses the operation or answers oddly", async () => {
			hub.handle("workload.containers", async () => {
				throw new AppError("BAD_REQUEST", "unknown operation");
			});
			expect(await owner.caller.service.containers({ id: serviceId })).toEqual({
				containers: [],
				supported: false,
			});
			hub.handle("workload.containers", async () => ({ containers: "garbage" }));
			expect(await owner.caller.service.containers({ id: serviceId })).toEqual({
				containers: [],
				supported: false,
			});
		});

		it("is empty, not an error, while the node is offline, and is gated like the logs", async () => {
			hub.setOnline(nodeId, false);
			expect(await owner.caller.service.containers({ id: serviceId })).toEqual({
				containers: [],
				supported: true,
			});
			hub.setOnline(nodeId);
			await expect(viewer.caller.service.containers({ id: serviceId })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(outsider.caller.service.containers({ id: serviceId })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		});
	});
});
