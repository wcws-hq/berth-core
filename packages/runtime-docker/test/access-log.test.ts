import {
	appendFile,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { followAccessLog } from "../src/access-log";
import { buildEdgeProxyOptions } from "../src/traefik";

const input = {
	bindAddress: "127.0.0.1",
	httpPort: 18088,
	httpsPort: 18443,
	dynamicDir: "/data/traefik/dynamic",
};

describe("edge proxy access log configuration", () => {
	it("keeps the access log off, and the mount away, until the directory is prepared", () => {
		const { options } = buildEdgeProxyOptions(input);
		expect(options.Cmd).toContain("--accesslog=false");
		expect(options.Cmd?.some((a) => a.startsWith("--accesslog.filepath"))).toBe(false);
		expect(options.HostConfig?.Mounts?.some((m) => m.Target === "/var/log/traefik")).toBe(false);
	});

	it("writes JSON to a file in a directory mounted read-write for the proxy only", () => {
		const { options } = buildEdgeProxyOptions({ ...input, accessLogDir: "/data/edge-access" });
		const cmd = options.Cmd ?? [];
		expect(cmd).toContain("--accesslog=true");
		expect(cmd).toContain("--accesslog.format=json");
		expect(cmd).toContain("--accesslog.filepath=/var/log/traefik/access.log");
		expect(cmd).not.toContain("--accesslog=false");
		expect(options.HostConfig?.Mounts).toContainEqual({
			Type: "bind",
			Source: "/data/edge-access",
			Target: "/var/log/traefik",
			ReadOnly: false,
		});
		// Still no socket and still a read-only root filesystem.
		expect(options.HostConfig?.ReadonlyRootfs).toBe(true);
		expect(JSON.stringify(options)).not.toContain("docker.sock");
	});

	it("drops every field except the whitelist, all headers and all query parameters at the source", () => {
		const cmd =
			buildEdgeProxyOptions({ ...input, accessLogDir: "/data/edge-access" }).options.Cmd ?? [];
		expect(cmd).toContain("--accesslog.fields.defaultmode=drop");
		expect(cmd).toContain("--accesslog.fields.headers.defaultmode=drop");
		expect(cmd).toContain("--accesslog.fields.queryparameters.defaultmode=drop");
		const kept = cmd
			.filter((a) => a.startsWith("--accesslog.fields.names."))
			.map((a) => a.slice("--accesslog.fields.names.".length));
		expect(kept.sort()).toEqual(
			[
				"ClientHost=keep",
				"DownstreamContentSize=keep",
				"DownstreamStatus=keep",
				"Duration=keep",
				"RequestHost=keep",
				"RequestMethod=keep",
				"RequestPath=keep",
				"RouterName=keep",
				"ServiceName=keep",
				"StartUTC=keep",
			].sort(),
		);
		// Nothing that could carry credentials is ever kept.
		const text = cmd.join(" ");
		for (const forbidden of [
			"ClientUsername",
			"RequestRefererHeader",
			"headers.names",
			"RequestLine",
		]) {
			expect(text).not.toContain(forbidden);
		}
	});

	it("changes the config hash so a proxy without the log is recreated once", () => {
		const without = buildEdgeProxyOptions(input).hash;
		const withLog = buildEdgeProxyOptions({ ...input, accessLogDir: "/data/edge-access" }).hash;
		expect(withLog).not.toBe(without);
	});
});

/** The follower polls a real file, so the tests give it real time between writes; there is no event to await. */
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("followAccessLog", () => {
	let dir = "";
	let reopened = 0;
	let controller = new AbortController();

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "wcws-access-"));
		reopened = 0;
		controller = new AbortController();
	});
	afterEach(async () => {
		controller.abort();
		await rm(dir, { recursive: true, force: true });
	});

	const follow = (maxBytes = 1024 * 1024) =>
		followAccessLog({
			dir,
			signal: controller.signal,
			maxBytes,
			pollMs: 10,
			reopen: async () => {
				reopened++;
				// The proxy reopens its file after the signal: a fresh file appears.
				await writeFile(join(dir, "access.log"), "");
			},
		});

	async function take(it: AsyncGenerator<string>, count: number): Promise<string[]> {
		const out: string[] = [];
		for await (const line of it) {
			out.push(line);
			if (out.length === count) break;
		}
		return out;
	}

	it("yields only lines written after it started", async () => {
		await writeFile(join(dir, "access.log"), "old-1\nold-2\n");
		const lines = take(follow(), 2);
		await pause(60);
		await appendFile(join(dir, "access.log"), "new-1\nnew-2\n");
		expect(await lines).toEqual(["new-1", "new-2"]);
	});

	it("waits for the file to appear and then reads it from the start", async () => {
		const lines = take(follow(), 2);
		await pause(60);
		await writeFile(join(dir, "access.log"), "a\nb\n");
		expect(await lines).toEqual(["a", "b"]);
	});

	it("joins a line written in two pieces and skips empty and oversized lines", async () => {
		await writeFile(join(dir, "access.log"), "");
		const lines = take(follow(), 2);
		await pause(40);
		await appendFile(join(dir, "access.log"), "hel");
		await pause(40);
		await appendFile(join(dir, "access.log"), `lo\n\n${"x".repeat(70_000)}\nlast\n`);
		expect(await lines).toEqual(["hello", "last"]);
	});

	it("rotates at the size cap, asks the proxy to reopen and loses no line", async () => {
		await writeFile(join(dir, "access.log"), "");
		const lines = take(follow(64), 2);
		await pause(40);
		await appendFile(join(dir, "access.log"), `${"a".repeat(80)}\n`);
		await pause(40);
		// Written to the old file by a proxy that has not switched yet, then to the new file.
		await appendFile(join(dir, "access.log"), "after-rotation\n");
		const got = await lines;
		expect(got[0]).toBe("a".repeat(80));
		expect(reopened).toBeGreaterThanOrEqual(1);
		expect(await readdir(dir)).toContain("access.log.1");
		const old = await stat(join(dir, "access.log.1"));
		expect(old.size).toBeGreaterThan(64);
		// The rotated file is the only extra file: the log is bounded to two files.
		expect((await readdir(dir)).sort()).toEqual(["access.log", "access.log.1"]);
		expect(got).toContain("after-rotation");
	});

	it.each([
		["fails", async () => Promise.reject(new Error("engine unreachable"))],
		["is ignored by the proxy", async () => undefined],
	])("puts the file back and keeps reading it when the reopen %s", async (_label, reopen) => {
		await writeFile(join(dir, "access.log"), "");
		let calls = 0;
		const lines = take(
			followAccessLog({
				dir,
				signal: controller.signal,
				maxBytes: 64,
				pollMs: 10,
				reopenWaitMs: 120,
				rotateRetryMs: 60_000,
				reopen: () => {
					calls++;
					return reopen();
				},
			}),
			3,
		);
		await pause(40);
		await appendFile(join(dir, "access.log"), `${"a".repeat(80)}\n`);
		await pause(500);
		// The proxy never switched files, so its next lines land in the same file.
		await appendFile(join(dir, "access.log"), "second\nthird\n");
		expect(await lines).toEqual(["a".repeat(80), "second", "third"]);
		// No stray rotated file: the log cannot grow in a file nobody reads, and it is not retried at once.
		expect(await readdir(dir)).toEqual(["access.log"]);
		expect(calls).toBe(1);
	});

	it("follows a file that was replaced from outside", async () => {
		await writeFile(join(dir, "access.log"), "");
		const lines = take(follow(), 1);
		await pause(40);
		await rename(join(dir, "access.log"), join(dir, "moved.log"));
		await writeFile(join(dir, "access.log"), "fresh\n");
		expect(await lines).toEqual(["fresh"]);
		expect(await readFile(join(dir, "moved.log"), "utf8")).toBe("");
	});

	it("stops when the signal aborts", async () => {
		await writeFile(join(dir, "access.log"), "");
		const lines = take(follow(), 1);
		await pause(30);
		controller.abort();
		expect(await lines).toEqual([]);
	});
});
