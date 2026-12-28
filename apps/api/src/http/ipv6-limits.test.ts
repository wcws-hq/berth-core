import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../test/harness";

const TOKEN = `${"a".repeat(41)}-_`;

describe("per-address limits count an IPv6 /64 as one client", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await createHarness({ WCWS_TRUST_PROXY: "true" });
	});
	afterAll(async () => {
		await h.close();
	});

	const hook = (ip: string) =>
		h.app.request(`/hooks/deploy/svc_none/${TOKEN}`, {
			method: "POST",
			headers: { "x-forwarded-for": ip },
		});

	it("stops an IPv6 client that spreads requests over the addresses of its own /64", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 70; i++)
			statuses.push((await hook(`2001:db8:aa:bb:${i}::${i + 1}`)).status);
		// The deploy hook allows 60 per minute per client: the rest are refused though every address was new.
		expect(statuses.slice(0, 60).every((s) => s === 404)).toBe(true);
		expect(statuses.slice(60).every((s) => s === 429)).toBe(true);
		// Another network is a different client.
		expect((await hook("2001:db8:aa:cc::1")).status).toBe(404);
	});

	it("still counts an IPv4 client per address", async () => {
		for (let i = 0; i < 60; i++) await hook("198.51.100.40");
		expect((await hook("198.51.100.40")).status).toBe(429);
		expect((await hook("198.51.100.41")).status).toBe(404);
	});
});
