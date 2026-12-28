import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkloadRef } from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IngressStore } from "../src/ingress-store";

const ref: WorkloadRef = {
	workloadId: "wl-1",
	orgSlug: "acme",
	projectSlug: "shop",
	environmentSlug: "prod",
	name: "web",
};
const mode = async (path: string) => (await stat(path)).mode & 0o777;

describe("IngressStore permissions", () => {
	let dataDir = "";
	let previousUmask = 0;
	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "wcws-ingress-"));
		// A hardened host can run the service with a strict umask; the proxy must still be able to read its config.
		previousUmask = process.umask(0o077);
	});
	afterEach(async () => {
		process.umask(previousUmask);
		await rm(dataDir, { recursive: true, force: true });
	});

	it("keeps dynamic/ world readable and tmp/ private under a strict umask", async () => {
		const store = new IngressStore(dataDir);
		const dynamic = await store.ensure();
		expect(await mode(dynamic)).toBe(0o755);
		expect(await mode(join(dataDir, "traefik", "tmp"))).toBe(0o700);
	});

	it("writes routing files the unprivileged proxy user can read", async () => {
		const store = new IngressStore(dataDir);
		await store.write(ref, "http: {}\n");
		expect(await mode(join(store.dynamicDir, store.fileName(ref)))).toBe(0o644);
		expect(await mode(store.dynamicDir)).toBe(0o755);
	});
});
