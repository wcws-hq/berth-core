import { queryLogs } from "@wcws/logger";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../test/harness";
import { redactPath } from "./redact";

const TOKEN = `${"a".repeat(41)}-_`;

describe("redactPath", () => {
	it("keeps the service id and removes the token of a deploy hook", () => {
		expect(redactPath(`/hooks/deploy/svc_abc123/${TOKEN}`)).toBe(
			"/hooks/deploy/svc_abc123/[redacted]",
		);
	});

	it("handles trailing slashes, extra segments and repeated slashes", () => {
		for (const path of [
			`/hooks/deploy/svc_abc123/${TOKEN}/`,
			`/hooks/deploy/svc_abc123/${TOKEN}/extra/more`,
			`//hooks//deploy/svc_abc123//${TOKEN}`,
			`/HOOKS/Deploy/svc_abc123/${TOKEN}`.toLowerCase(),
		]) {
			const out = redactPath(path);
			expect(out, path).toBe("/hooks/deploy/svc_abc123/[redacted]");
			expect(out).not.toContain(TOKEN);
		}
	});

	it("sees through URL-encoded forms, also encoded twice", () => {
		const variants = [
			`/hooks/%64eploy/svc_abc123/${TOKEN}`,
			`/hooks/deploy/svc_abc123/%5A${TOKEN.slice(1)}`,
			`/hooks/deploy/svc_abc123%2F${TOKEN}`,
			`/hooks%2Fdeploy%2Fsvc_abc123%2F${TOKEN}`,
			`/hooks/deploy/svc_abc123/%255A${TOKEN.slice(1)}`,
			`/hooks/deploy/svc_abc123/%zz${TOKEN}`,
		];
		for (const path of variants) {
			const out = redactPath(path);
			expect(out, path).toBe("/hooks/deploy/svc_abc123/[redacted]");
			expect(out).not.toContain(TOKEN.slice(1));
		}
	});

	it("removes the invitation id from the page an invited person opens", () => {
		expect(redactPath("/invite/inv_secret123")).toBe("/invite/[redacted]");
		expect(redactPath("/invite/inv_secret123/")).toBe("/invite/[redacted]");
	});

	it("returns every other path exactly as given", () => {
		for (const path of [
			"/api/trpc/me.get",
			"/hooks/git/prov_1",
			"/hooks/deploy/svc_abc123",
			"/healthz",
			"/assets/index-AbC123.js",
			"/invite",
			"/%zz/odd",
		]) {
			expect(redactPath(path)).toBe(path);
		}
	});
});

describe("request log", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await createHarness();
	});
	afterAll(async () => {
		await h.close();
	});

	it("never records a deploy hook token or an invitation id, whatever the encoding", async () => {
		const marker = `svc_logredact${Date.now().toString(36)}`;
		const paths = [
			`/hooks/deploy/${marker}/${TOKEN}`,
			`/hooks/deploy/${marker}/${TOKEN}/`,
			`/hooks/%64eploy/${marker}/${TOKEN}`,
			`/hooks/deploy/${marker}%2F${TOKEN}`,
		];
		for (const path of paths) await h.app.request(path, { method: "POST" });
		await h.app.request("/invite/inv_redactme123", { method: "GET" });

		const records = queryLogs({ module: "http", limit: 200 });
		const text = JSON.stringify(records);
		expect(text).not.toContain(TOKEN);
		expect(text).not.toContain(TOKEN.slice(1));
		expect(text).not.toContain("inv_redactme123");
		const logged = records.filter((r) => String(r.path ?? "").includes(marker));
		expect(logged).toHaveLength(paths.length);
		for (const r of logged) expect(r.path).toBe(`/hooks/deploy/${marker}/[redacted]`);
	});
});
