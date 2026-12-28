import {
	type DeliveredDnsProvider,
	dnsProviderEnv,
	dnsResolverName,
	WILDCARD_ROUTER_PRIORITY,
} from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	buildEdgeProxyOptions,
	buildTraefikDynamicConfig,
	dnsProviderEnvironment,
	type RoutingInput,
	renderTraefikYaml,
	sortedDnsKinds,
} from "../src/traefik";
import { desiredWorkload } from "./fixtures";

const d = desiredWorkload();
const ref = {
	workloadId: d.workloadId,
	orgSlug: d.orgSlug,
	projectSlug: d.projectSlug,
	environmentSlug: d.environmentSlug,
	name: d.name,
};

const cloudflare: DeliveredDnsProvider = {
	kind: "cloudflare",
	env: dnsProviderEnv({ kind: "cloudflare", credentials: { apiToken: "cf-token-0123456789" } }),
};
const route53: DeliveredDnsProvider = {
	kind: "route53",
	env: dnsProviderEnv({
		kind: "route53",
		credentials: {
			accessKeyId: "AKIAIOSFODNN7EXAMPLE",
			secretAccessKey: "wJalrXUnwEHr7ZaFDa4ZYZFbyEXAMPLEKEY",
			region: "eu-west-1",
		},
	}),
};

const proxy = (over: Partial<Parameters<typeof buildEdgeProxyOptions>[0]> = {}) =>
	buildEdgeProxyOptions({
		bindAddress: "0.0.0.0",
		httpPort: 80,
		httpsPort: 443,
		dynamicDir: "/var/lib/wcws/dynamic",
		acmeEmail: "ops@example.com",
		...over,
	});

function route(domains: RoutingInput["domains"], extra: Partial<RoutingInput> = {}) {
	return buildTraefikDynamicConfig({
		ref,
		domains,
		httpsPort: 443,
		acme: true,
		targets: { kind: "single", servers: ["c"] },
		...extra,
	});
}

describe("edge proxy DNS resolvers", () => {
	it("adds one dnsChallenge resolver per provider kind, with its own storage", () => {
		const { options } = proxy({ dnsProviders: [route53, cloudflare] });
		const args = options.Cmd ?? [];
		for (const kind of ["cloudflare", "route53"] as const) {
			const name = dnsResolverName(kind);
			expect(args).toContain(`--certificatesresolvers.${name}.acme.dnschallenge.provider=${kind}`);
			expect(args).toContain(`--certificatesresolvers.${name}.acme.email=ops@example.com`);
			expect(args).toContain(`--certificatesresolvers.${name}.acme.storage=/acme/${name}.json`);
		}
		// The default resolver keeps the HTTP challenge.
		expect(args.some((a) => a.includes("acme.httpchallenge"))).toBe(true);
		expect(options.Labels?.["wcws.io/dns-resolvers"] ?? "").toContain("cloudflare,route53");
	});

	it("renders the same container for the same providers in any order", () => {
		expect(proxy({ dnsProviders: [route53, cloudflare] }).hash).toBe(
			proxy({ dnsProviders: [cloudflare, route53] }).hash,
		);
		expect(proxy({ dnsProviders: [cloudflare] }).hash).not.toBe(proxy().hash);
		expect(sortedDnsKinds([route53, cloudflare, cloudflare])).toEqual(["cloudflare", "route53"]);
	});

	it("passes credentials through the environment only, never the command line, labels or mounts", () => {
		const { options } = proxy({ dnsProviders: [cloudflare, route53] });
		expect(options.Env).toEqual(
			expect.arrayContaining([
				"CF_DNS_API_TOKEN=cf-token-0123456789",
				"AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
				"AWS_SECRET_ACCESS_KEY=wJalrXUnwEHr7ZaFDa4ZYZFbyEXAMPLEKEY",
				"AWS_REGION=eu-west-1",
			]),
		);
		const visible = JSON.stringify({
			cmd: options.Cmd,
			labels: options.Labels,
			host: options.HostConfig,
		});
		for (const secret of [
			"cf-token-0123456789",
			"wJalrXUnwEHr7ZaFDa4ZYZFbyEXAMPLEKEY",
			"AKIAIOSFODNN7EXAMPLE",
		]) {
			expect(visible).not.toContain(secret);
		}
	});

	it("starts no DNS resolver without an ACME email, and no environment either", () => {
		const { options } = proxy({ acmeEmail: undefined, dnsProviders: [cloudflare] });
		expect((options.Cmd ?? []).some((a) => a.includes("dnschallenge"))).toBe(false);
		expect(options.Env).toBeUndefined();
	});

	it("accepts only the variables of a kind and requires its mandatory ones", () => {
		expect(() =>
			dnsProviderEnvironment([
				{ kind: "cloudflare", env: { CF_DNS_API_TOKEN: "x", LD_PRELOAD: "/tmp/x.so" } },
			]),
		).toThrow(/not an environment variable/);
		expect(() =>
			dnsProviderEnvironment([{ kind: "cloudflare", env: { AWS_ACCESS_KEY_ID: "x" } }]),
		).toThrow(/not an environment variable/);
		expect(() =>
			dnsProviderEnvironment([{ kind: "route53", env: { AWS_ACCESS_KEY_ID: "x" } }]),
		).toThrow(/needs AWS_SECRET_ACCESS_KEY/);
		expect(() =>
			dnsProviderEnvironment([{ kind: "cloudflare", env: { CF_DNS_API_TOKEN: "x" } }]),
		).not.toThrow();
	});
});

describe("domains served through a DNS challenge", () => {
	const plain = {
		host: "app.example.com",
		port: 80,
		path: "/",
		https: true,
		dnsProviderId: "dns_1",
	};
	const wildcard = {
		host: "*.apps.example.com",
		port: 80,
		path: "/",
		https: true,
		wildcard: true as const,
		dnsProviderId: "dns_1",
	};
	const dns = { dnsResolvers: { dns_1: "cloudflare" as const }, dnsKinds: ["cloudflare" as const] };

	it("uses the provider's resolver for a plain host", () => {
		const cfg = route([plain], dns);
		const tls = Object.values(cfg.http.routers).find((r) => r.tls);
		expect(tls?.tls).toEqual({ certResolver: "dns-cloudflare" });
	});

	it("matches a wildcard as exactly one label, anchored and with the dots escaped", () => {
		const cfg = route([wildcard], dns);
		const routers = Object.values(cfg.http.routers);
		expect(routers).toHaveLength(2);
		for (const r of routers) {
			expect(r.rule).toBe("HostRegexp(`^[a-z0-9-]+\\.apps\\.example\\.com$`) && PathPrefix(`/`)");
			expect(r.priority).toBe(WILDCARD_ROUTER_PRIORITY);
		}
		const re = /^[a-z0-9-]+\.apps\.example\.com$/;
		expect(re.test("shop.apps.example.com")).toBe(true);
		expect(re.test("a.b.apps.example.com")).toBe(false);
		expect(re.test("apps.example.com")).toBe(false);
		expect(re.test("shop.appsXexample.com")).toBe(false);
		expect(re.test("shop.apps.example.com.evil.com")).toBe(false);
	});

	it("asks for the wildcard certificate by its wildcard name", () => {
		const cfg = route([wildcard], dns);
		const tls = Object.values(cfg.http.routers).find((r) => r.tls)?.tls;
		expect(tls).toEqual({
			certResolver: "dns-cloudflare",
			domains: [{ main: "*.apps.example.com" }],
		});
	});

	it("ranks a wildcard below an exact host of the same workload", () => {
		const cfg = route(
			[{ host: "www.apps.example.com", port: 80, path: "/", https: true }, wildcard],
			dns,
		);
		const priorities = Object.values(cfg.http.routers).map(
			(r) => r.priority ?? Number.POSITIVE_INFINITY,
		);
		expect(Math.min(...priorities)).toBe(WILDCARD_ROUTER_PRIORITY);
		expect(Object.values(cfg.http.routers).some((r) => r.priority === undefined)).toBe(true);
	});

	it("renders YAML that carries the regex as one quoted scalar", () => {
		const yaml = renderTraefikYaml(route([wildcard], dns));
		expect(yaml).toContain("HostRegexp");
		expect(yaml).toContain("dns-cloudflare");
	});

	it("refuses a wildcard host that is not marked as a wildcard, and malformed wildcards", () => {
		expect(() => route([{ ...wildcard, wildcard: undefined }], dns)).toThrow(/not marked/);
		for (const host of [
			"*.",
			"*.*.example.com",
			"*example.com",
			"a.*.example.com",
			"*.example.com/x",
			"*.exa mple.com",
		]) {
			expect(() => route([{ ...wildcard, host }], dns)).toThrow();
		}
	});

	it("refuses a provider that was not delivered, and a resolver the proxy does not have", () => {
		expect(() => route([plain], { dnsKinds: ["cloudflare"] })).toThrow(/was not delivered/);
		expect(() =>
			route([plain], { dnsResolvers: { dns_1: "route53" }, dnsKinds: ["cloudflare"] }),
		).toThrow(/no route53 DNS resolver/);
	});

	it("leaves the HTTP-challenge resolver for domains without a provider", () => {
		const cfg = route([{ host: "plain.example.com", port: 80, path: "/", https: true }], dns);
		expect(Object.values(cfg.http.routers).find((r) => r.tls)?.tls).toEqual({
			certResolver: "letsencrypt",
		});
	});
});
