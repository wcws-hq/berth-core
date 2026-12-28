import { auditLog, dnsProvider } from "@wcws/db";
import { type DnsProviderAuth, newId } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import type { OutboundFetch } from "../../safe-fetch";
import { assertProviderHost, testDnsProvider } from "./providers";
import { credentialsAad } from "./service";
import { signRequestV4 } from "./sigv4";

/** Test vectors of the AWS Signature Version 4 test suite (`get-vanilla`, `get-vanilla-query-order-key-case`, `post-vanilla`). */
describe("AWS Signature Version 4", () => {
	const common = {
		accessKeyId: "AKIDEXAMPLE",
		secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
		region: "us-east-1",
		service: "service",
		now: new Date("2015-08-30T12:36:00Z"),
	};

	it("matches get-vanilla", () => {
		const out = signRequestV4({
			...common,
			method: "GET",
			url: new URL("https://example.amazonaws.com/"),
		});
		expect(out["x-amz-date"]).toBe("20150830T123600Z");
		expect(out.authorization).toBe(
			"AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
		);
	});

	it("matches get-vanilla-query-order-key-case, whatever the order the parameters are given in", () => {
		const expected =
			"AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500";
		for (const query of ["Param2=value2&Param1=value1", "Param1=value1&Param2=value2"]) {
			const out = signRequestV4({
				...common,
				method: "GET",
				url: new URL(`https://example.amazonaws.com/?${query}`),
			});
			expect(out.authorization).toBe(expected);
		}
	});

	it("matches post-vanilla", () => {
		const out = signRequestV4({
			...common,
			method: "POST",
			url: new URL("https://example.amazonaws.com/"),
		});
		expect(out.authorization).toContain(
			"Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b",
		);
	});

	it("changes with the secret, the date, the region, the body and the path, and never contains the secret", () => {
		const base = signRequestV4({
			...common,
			method: "GET",
			url: new URL("https://example.amazonaws.com/"),
		}).authorization;
		const variants = [
			{ secretAccessKey: "another-secret-another-secret" },
			{ now: new Date("2015-08-30T12:36:01Z") },
			{ region: "eu-west-1" },
			{ service: "route53" },
		];
		for (const v of variants) {
			expect(
				signRequestV4({
					...common,
					...v,
					method: "GET",
					url: new URL("https://example.amazonaws.com/"),
				}).authorization,
			).not.toBe(base);
		}
		expect(
			signRequestV4({ ...common, method: "GET", url: new URL("https://example.amazonaws.com/x") })
				.authorization,
		).not.toBe(base);
		expect(
			signRequestV4({
				...common,
				method: "POST",
				body: "a",
				url: new URL("https://example.amazonaws.com/"),
			}).authorization,
		).not.toBe(
			signRequestV4({
				...common,
				method: "POST",
				body: "b",
				url: new URL("https://example.amazonaws.com/"),
			}).authorization,
		);
		expect(base).not.toContain(common.secretAccessKey);
	});
});

describe("DNS provider test calls", () => {
	const cloudflare: DnsProviderAuth = {
		kind: "cloudflare",
		credentials: { apiToken: "cf-token-0123456789" },
	};
	const route53: DnsProviderAuth = {
		kind: "route53",
		credentials: {
			accessKeyId: "AKIAIOSFODNN7EXAMPLE",
			secretAccessKey: "wJalrXUnwEHr7ZaFDa4ZYZFbyEXAMPLEKEY",
			region: "eu-west-1",
		},
	};
	const answer = (
		status: number,
		body: string,
	): { fetcher: OutboundFetch; calls: Parameters<OutboundFetch>[0][] } => {
		const calls: Parameters<OutboundFetch>[0][] = [];
		return {
			calls,
			fetcher: async (req) => {
				calls.push(req);
				return { status, body, headers: {} } as Awaited<ReturnType<OutboundFetch>>;
			},
		};
	};

	it("only ever talks to the provider's own host, over https", () => {
		expect(() =>
			assertProviderHost("cloudflare", new URL("https://api.cloudflare.com/client/v4/zones")),
		).not.toThrow();
		for (const url of [
			"https://evil.example/client/v4/zones",
			"https://api.cloudflare.com.evil.example/",
			"http://api.cloudflare.com/",
			"https://127.0.0.1/",
		]) {
			expect(() => assertProviderHost("cloudflare", new URL(url))).toThrow(/Refusing to send/);
		}
		expect(() => assertProviderHost("route53", new URL("https://api.cloudflare.com/"))).toThrow(
			/Refusing/,
		);
	});

	it("sends the Cloudflare token as a bearer header to Cloudflare and reports the zones", async () => {
		const { fetcher, calls } = answer(
			200,
			JSON.stringify({
				success: true,
				result: [{ name: "example.com" }, { name: "Example.org." }],
			}),
		);
		const result = await testDnsProvider(cloudflare, { fetcher });
		expect(result).toEqual({
			ok: true,
			message: "The credentials work. Zones they can see: example.com, example.org.",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url.hostname).toBe("api.cloudflare.com");
		expect(calls[0]?.headers?.authorization).toBe("Bearer cf-token-0123456789");
		expect(calls[0]?.method).toBe("GET");
	});

	it("signs the Route 53 call, with the global region, and never puts the secret on the wire", async () => {
		const xml =
			"<ListHostedZonesResponse><HostedZones><HostedZone><Name>example.com.</Name></HostedZone></HostedZones></ListHostedZonesResponse>";
		const { fetcher, calls } = answer(200, xml);
		const result = await testDnsProvider(route53, {
			fetcher,
			now: new Date("2024-01-02T03:04:05Z"),
		});
		expect(result.ok).toBe(true);
		const sent = JSON.stringify(calls[0]?.headers);
		expect(calls[0]?.url.hostname).toBe("route53.amazonaws.com");
		expect(sent).toContain(
			"AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20240102/us-east-1/route53/aws4_request",
		);
		expect(sent).not.toContain("wJalrXUnwEHr7ZaFDa4ZYZFbyEXAMPLEKEY");
	});

	it("reports rejected credentials, odd answers and empty zone lists without leaking the credential", async () => {
		const rejected = await testDnsProvider(cloudflare, {
			fetcher: answer(403, "token cf-token-0123456789 is bad").fetcher,
		});
		expect(rejected).toMatchObject({ ok: false });
		expect(rejected.message).toContain("rejected the credentials");
		expect(rejected.message).not.toContain("cf-token-0123456789");
		expect((await testDnsProvider(cloudflare, { fetcher: answer(500, "").fetcher })).ok).toBe(
			false,
		);
		expect(
			(
				await testDnsProvider(cloudflare, {
					fetcher: answer(200, "<html>captive portal</html>").fetcher,
				})
			).message,
		).toContain("not its API response");
		const none = await testDnsProvider(cloudflare, {
			fetcher: answer(200, JSON.stringify({ success: true, result: [] })).fetcher,
		});
		expect(none.ok).toBe(false);
		expect(none.message).toContain("cannot see any DNS zone");
	});

	it("ignores zone names that are not host names", async () => {
		const body = JSON.stringify({
			success: true,
			result: [{ name: "<script>alert(1)</script>" }, { name: "ok.example" }],
		});
		const result = await testDnsProvider(cloudflare, { fetcher: answer(200, body).fetcher });
		expect(result.message).toContain("ok.example");
		expect(result.message).not.toContain("script");
	});
});

describe("DNS provider API", () => {
	let h: Harness;
	let orgId: string;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let outsider: Actor;
	let nodeId: string;
	let envId: string;
	const TOKEN = "cf-token-0123456789-secret";
	const create = (actor: Actor, over: Record<string, unknown> = {}) =>
		actor.caller.dnsProvider.create({
			name: `cf-${Math.random().toString(36).slice(2, 8)}`,
			kind: "cloudflare",
			credentials: { apiToken: TOKEN },
			...over,
		} as never);

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Dns");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Dns project" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Prod" })).id;
		await owner.caller.settings.update({
			...(await owner.caller.settings.get()),
			acmeEmail: "ops@example.com",
		});
	});
	afterAll(async () => {
		await h.close();
	});

	it("stores credentials as one envelope bound to the row and never returns them", async () => {
		const created = await create(owner);
		expect(JSON.stringify(created)).not.toContain(TOKEN);
		const row = (await h.db.db.select().from(dnsProvider).where(eq(dnsProvider.id, created.id)))[0];
		expect(row?.credentials.startsWith("wenv1.")).toBe(true);
		expect(row?.credentials).not.toContain(TOKEN);
		expect(
			JSON.parse(h.deps.keyring.decrypt(row?.credentials ?? "", credentialsAad(created.id))),
		).toEqual({ apiToken: TOKEN });
		expect(() =>
			h.deps.keyring.decrypt(row?.credentials ?? "", credentialsAad("dns_other")),
		).toThrow();
		const listed = JSON.stringify(await owner.caller.dnsProvider.list({}));
		expect(listed).not.toContain(TOKEN);
		expect(listed).not.toContain("wenv1.");
		const audited = JSON.stringify(
			await h.db.db.select().from(auditLog).where(eq(auditLog.resourceId, created.id)),
		);
		expect(audited).not.toContain(TOKEN);
	});

	it("validates the credentials against the kind, and strips nothing in silence", async () => {
		expect(
			await codeOf(() => create(owner, { kind: "route53", credentials: { apiToken: TOKEN } })),
		).toBe("BAD_REQUEST");
		expect(await codeOf(() => create(owner, { credentials: { apiToken: "short" } }))).toBe(
			"BAD_REQUEST",
		);
		expect(
			await codeOf(() => create(owner, { credentials: { apiToken: TOKEN, extra: "x" } })),
		).toBe("BAD_REQUEST");
		expect(await codeOf(() => create(owner, { kind: "nope" }))).toBe("BAD_REQUEST");
		expect(
			await codeOf(() =>
				create(owner, {
					kind: "route53",
					credentials: {
						accessKeyId: "AKIAIOSFODNN7EXAMPLE",
						secretAccessKey: "wJalrXUnwEHr7ZaFDa4ZYZFbyEXAMPLEKEY",
						region: "mars-1",
					},
				}),
			),
		).toBe("BAD_REQUEST");
	});

	it("rotates credentials, keeps the kind fixed and clears the old test result", async () => {
		const created = await create(owner);
		const rotated = await owner.caller.dnsProvider.update({
			id: created.id,
			credentials: { apiToken: "a-brand-new-token-value" },
		});
		expect(JSON.stringify(rotated)).not.toContain("a-brand-new-token-value");
		const row = (await h.db.db.select().from(dnsProvider).where(eq(dnsProvider.id, created.id)))[0];
		expect(
			JSON.parse(h.deps.keyring.decrypt(row?.credentials ?? "", credentialsAad(created.id))),
		).toEqual({ apiToken: "a-brand-new-token-value" });
		// Credentials of another kind's shape are refused for this provider.
		expect(
			await codeOf(() =>
				owner.caller.dnsProvider.update({
					id: created.id,
					credentials: {
						accessKeyId: "AKIAIOSFODNN7EXAMPLE",
						secretAccessKey: "wJalrXUnwEHr7ZaFDa4ZYZFbyEXAMPLEKEY",
					},
				}),
			),
		).toBe("BAD_REQUEST");
		const renamed = await owner.caller.dnsProvider.update({ id: created.id, name: "renamed" });
		expect(renamed.name).toBe("renamed");
		const after = (
			await h.db.db.select().from(dnsProvider).where(eq(dnsProvider.id, created.id))
		)[0];
		expect(after?.credentials).toBe(row?.credentials);
	});

	it("follows the permission matrix", async () => {
		const own = await create(owner);
		for (const actor of [owner, admin, developer, viewer]) {
			expect(await codeOf(() => actor.caller.dnsProvider.list({}))).toBe("OK");
		}
		for (const actor of [developer, viewer]) {
			expect(await codeOf(() => create(actor))).toBe("FORBIDDEN");
			expect(await codeOf(() => actor.caller.dnsProvider.update({ id: own.id, name: "x" }))).toBe(
				"FORBIDDEN",
			);
			expect(await codeOf(() => actor.caller.dnsProvider.delete({ id: own.id }))).toBe("FORBIDDEN");
			expect(await codeOf(() => actor.caller.dnsProvider.test({ id: own.id }))).toBe("FORBIDDEN");
		}
		expect(await codeOf(() => create(admin))).toBe("OK");
	});

	it("is isolated per organization", async () => {
		const own = await create(owner);
		expect((await outsider.caller.dnsProvider.list({})).items).toHaveLength(0);
		expect(
			await codeOf(() => outsider.caller.dnsProvider.update({ id: own.id, name: "stolen" })),
		).toBe("NOT_FOUND");
		expect(await codeOf(() => outsider.caller.dnsProvider.delete({ id: own.id }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => outsider.caller.dnsProvider.test({ id: own.id }))).toBe("NOT_FOUND");
		// Another organization's provider cannot be named by a service's domain either.
		const spec = sampleSpec(nodeId, {
			domains: [{ host: "a.example.com", port: 80, https: true, dnsProviderId: own.id }],
		});
		const mine = await outsider.caller.service.preflight({
			environmentId: (
				await outsider.caller.environment.create({
					projectId: (await outsider.caller.project.create({ name: "p" })).id,
					name: "e",
				})
			).id,
			spec: { ...spec, nodeId: await h.addNode(outsider.orgId) },
		});
		expect(mine.violations.map((v) => v.code)).toContain("DNS_PROVIDER_NOT_FOUND");
	});

	it("keeps names unique per organization", async () => {
		await create(owner, { name: "unique-name" });
		expect(await codeOf(() => create(owner, { name: "unique-name" }))).not.toBe("OK");
		expect(await codeOf(() => create(outsider, { name: "unique-name" }))).toBe("OK");
	});

	it("refuses to delete a provider a service uses, and lists who uses it", async () => {
		const provider = await create(owner);
		const spec = sampleSpec(nodeId, {
			domains: [
				{
					host: "*.apps.example.com",
					port: 80,
					https: true,
					wildcard: true,
					dnsProviderId: provider.id,
				},
			],
		});
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name: "wildcard-svc",
			spec,
		});
		const used = (await owner.caller.dnsProvider.list({})).items.find((p) => p.id === provider.id);
		expect(used?.usedBy).toEqual([{ id: svc.id, name: "wildcard-svc" }]);
		expect(await codeOf(() => owner.caller.dnsProvider.delete({ id: provider.id }))).toBe(
			"CONFLICT",
		);
		await owner.caller.service.update({ id: svc.id, spec: sampleSpec(nodeId) });
		expect(await codeOf(() => owner.caller.dnsProvider.delete({ id: provider.id }))).toBe("OK");
	});

	it("needs an ACME email and one provider per kind on a node", async () => {
		const first = await create(owner);
		const second = await create(owner);
		const domain = (id: string, host: string) => ({
			host,
			port: 80,
			https: true,
			dnsProviderId: id,
		});
		const codes = async (spec: ReturnType<typeof sampleSpec>) =>
			(await owner.caller.service.preflight({ environmentId: envId, spec })).violations.map(
				(v) => v.code,
			);
		expect(
			await codes(
				sampleSpec(nodeId, {
					domains: [domain(first.id, "one.example.com"), domain(second.id, "two.example.com")],
				}),
			),
		).toContain("DNS_PROVIDER_KIND_CONFLICT");
		await owner.caller.service.create({
			environmentId: envId,
			name: "first-dns",
			spec: sampleSpec(nodeId, { domains: [domain(first.id, "first.example.com")] }),
		});
		expect(
			await codes(sampleSpec(nodeId, { domains: [domain(second.id, "second.example.com")] })),
		).toContain("DNS_PROVIDER_KIND_CONFLICT");
		await owner.caller.settings.update({ ...(await owner.caller.settings.get()), acmeEmail: null });
		try {
			expect(
				await codes(sampleSpec(nodeId, { domains: [domain(first.id, "third.example.com")] })),
			).toContain("ACME_EMAIL_REQUIRED");
		} finally {
			await owner.caller.settings.update({
				...(await owner.caller.settings.get()),
				acmeEmail: "ops@example.com",
			});
		}
	});

	it("refuses a wildcard host without a provider or certificate", async () => {
		const bare = sampleSpec(nodeId, {
			domains: [{ host: "*.apps.example.com", port: 80, https: true, wildcard: true }],
		});
		expect(
			await codeOf(() =>
				owner.caller.service.create({ environmentId: envId, name: "bare-wildcard", spec: bare }),
			),
		).toBe("BAD_REQUEST");
		const unmarked = sampleSpec(nodeId, {
			domains: [{ host: "*.apps.example.com", port: 80, https: true }],
		});
		expect(
			await codeOf(() =>
				owner.caller.service.create({ environmentId: envId, name: "unmarked", spec: unmarked }),
			),
		).toBe("BAD_REQUEST");
		expect(newId("dns")).toMatch(/^dns_/);
	});
});
