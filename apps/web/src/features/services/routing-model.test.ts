import { describe, expect, it } from "vitest";
import {
	certificateCovers,
	certificateWarnings,
	dnsProviderHint,
	hostPortWarnings,
	isWildcardHost,
	nodePortProblem,
	publishIssues,
	redirectIssues,
	redirectSummary,
	withWildcard,
	wwwRedirectNote,
} from "./routing-model";
import {
	buildSpec,
	defaultSpecForm,
	newRid,
	type RedirectRow,
	type SpecForm,
	specToForm,
} from "./spec-form";

function form(over: Partial<SpecForm> = {}): SpecForm {
	return { ...defaultSpecForm("nod_dev"), image: "nginx:1.27", ...over };
}

const domain = (host: string, https = true, certificateId = "") => ({
	rid: newRid(),
	host,
	port: "8080",
	path: "/",
	https,
	certificateId,
	dnsProviderId: "",
});

const port = (container: string, over: Partial<SpecForm["ports"][number]> = {}) => ({
	rid: newRid(),
	container,
	protocol: "tcp" as const,
	publish: false,
	hostPort: "",
	bindAddress: "",
	...over,
});

const redirect = (over: Partial<RedirectRow> = {}): RedirectRow => ({
	rid: newRid(),
	fromHost: "",
	fromPath: "",
	toUrl: "https://shop.halloran.supply/catalog",
	permanent: true,
	preservePath: false,
	...over,
});

describe("redirect rows in the spec", () => {
	it("builds optional fields only when filled and keeps the toggles", () => {
		const built = buildSpec(
			form({
				ports: [port("8080")],
				domains: [domain("shop.halloran.supply")],
				redirects: [
					redirect({
						fromHost: "Old.Halloran.Supply",
						fromPath: "/old",
						permanent: false,
						preservePath: true,
					}),
					redirect({ toUrl: "HTTPS://Halloran.Supply/Home" }),
				],
				wwwRedirect: "to-root",
			}),
		);
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec.redirects).toEqual([
			{
				fromHost: "old.halloran.supply",
				fromPath: "/old",
				toUrl: "https://shop.halloran.supply/catalog",
				permanent: false,
				preservePath: true,
			},
			{ toUrl: "https://halloran.supply/Home", permanent: true, preservePath: false },
		]);
		expect(built.spec.wwwRedirect).toBe("to-root");
	});

	it("reports a bad target, host and path on the row fields", () => {
		const built = buildSpec(
			form({
				redirects: [redirect({ toUrl: "ftp://x", fromHost: "not a host", fromPath: "no-slash" })],
			}),
		);
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues.map((i) => i.path).sort()).toEqual([
			"redirects.0.fromHost",
			"redirects.0.fromPath",
			"redirects.0.toUrl",
		]);
	});

	it("catches a redirect loop with the shared cycle search", () => {
		const built = buildSpec(
			form({
				ports: [port("8080")],
				domains: [domain("a.example.com"), domain("b.example.com")],
				redirects: [
					redirect({ fromHost: "a.example.com", toUrl: "https://b.example.com/" }),
					redirect({ fromHost: "b.example.com", toUrl: "https://a.example.com/" }),
				],
			}),
		);
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues.map((i) => i.path)).toEqual(["redirects.0.toUrl", "redirects.1.toUrl"]);
	});

	it("allows a redirect to another host", () => {
		const built = buildSpec(
			form({
				ports: [port("8080")],
				domains: [domain("a.example.com")],
				redirects: [redirect({ fromHost: "a.example.com", toUrl: "https://b.example.com/" })],
			}),
		);
		expect(built.ok).toBe(true);
		if (built.ok) expect(redirectIssues(built.spec)).toEqual([]);
	});

	it("attributes a loop through the www redirect to wwwRedirect", () => {
		const built = buildSpec(
			form({
				ports: [port("8080")],
				domains: [domain("www.example.com")],
				wwwRedirect: "to-www",
				redirects: [redirect({ fromHost: "www.example.com", toUrl: "https://example.com/" })],
			}),
		);
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues.map((i) => i.path)).toContain("wwwRedirect");
	});

	it("words the www modes and the summary line", () => {
		expect(wwwRedirectNote("none")).toMatch(/exactly as listed/);
		expect(wwwRedirectNote("to-www")).toMatch(/\(example\.com\) are sent to www\.example\.com/);
		expect(wwwRedirectNote("to-root")).toMatch(/\(www\.example\.com\) are sent to example\.com/);
		expect(
			redirectSummary(
				redirect({ fromHost: "shop.halloran.supply", fromPath: "/old", preservePath: true }),
			),
		).toBe(
			"301 shop.halloran.supply/old to https://shop.halloran.supply/catalog, keeping the rest of the path",
		);
		expect(redirectSummary(redirect({ permanent: false }))).toBe(
			"302 every domain to https://shop.halloran.supply/catalog",
		);
	});
});

describe("older specs without the new keys", () => {
	it("opens as an empty routing form and builds back to the defaults", () => {
		const built = buildSpec(form());
		if (!built.ok) throw new Error("expected a valid spec");
		const { redirects, wwwRedirect, basicAuth, configMounts, ...old } = built.spec;
		expect([redirects, wwwRedirect, basicAuth, configMounts]).toEqual([[], "none", undefined, []]);
		const reopened = specToForm(old as typeof built.spec);
		expect(reopened.redirects).toEqual([]);
		expect(reopened.wwwRedirect).toBe("none");
		expect(reopened.basicAuth).toEqual([]);
		expect(reopened.configMounts).toEqual([]);
		expect(buildSpec(reopened)).toEqual(built);
	});

	it("round-trips every new field through the form", () => {
		const first = buildSpec(
			form({
				ports: [
					port("25565", { publish: true, hostPort: "25565", bindAddress: "0.0.0.0" }),
					port("8080"),
				],
				domains: [domain("shop.halloran.supply", true, "crt_wildcard")],
				redirects: [redirect({ fromHost: "shop.halloran.supply", fromPath: "/old" })],
				wwwRedirect: "to-www",
				basicAuth: [
					{ rid: newRid(), username: "ops", secretName: "S1", password: "", stored: true },
				],
				configMounts: [
					{
						rid: newRid(),
						mountPath: "/etc/shop",
						files: [
							{
								rid: newRid(),
								name: "a.conf",
								content: "k=v\n",
								secret: false,
								secretName: "",
								stored: false,
							},
							{
								rid: newRid(),
								name: "key",
								content: "",
								secret: true,
								secretName: "S2",
								stored: true,
							},
						],
					},
				],
			}),
		);
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.spec.ports[0]?.publish).toEqual({ hostPort: 25565, bindAddress: "0.0.0.0" });
		expect(first.spec.ports[1]?.publish).toBeUndefined();
		expect(first.spec.domains[0]?.certificateId).toBe("crt_wildcard");
		expect(buildSpec(specToForm(first.spec))).toEqual(first);
	});

	it("drops the certificate of a domain that is not https", () => {
		const built = buildSpec(
			form({ ports: [port("8080")], domains: [domain("shop.halloran.supply", false, "crt_x")] }),
		);
		expect(built.ok && built.spec.domains[0]?.certificateId).toBeUndefined();
	});
});

describe("published ports", () => {
	it("flags a reserved host port inline and builds nothing", () => {
		const built = buildSpec(form({ ports: [port("8080", { publish: true, hostPort: "443" })] }));
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues).toMatchObject([
			{ path: "ports.0.publish.hostPort", message: expect.stringContaining("HTTPS edge proxy") },
		]);
	});

	it("flags two entries that publish the same host port", () => {
		const issues = publishIssues(
			form({
				ports: [
					port("8080", { publish: true, hostPort: "9000" }),
					port("8081", { publish: true, hostPort: "9000" }),
				],
			}),
		);
		expect(issues.map((i) => i.path)).toEqual(["ports.1.publish.hostPort"]);
		const split = publishIssues(
			form({
				ports: [
					port("8080", { publish: true, hostPort: "9000", bindAddress: "10.0.0.5" }),
					port("8081", { publish: true, hostPort: "9000", bindAddress: "10.0.0.6" }),
				],
			}),
		);
		expect(split).toEqual([]);
	});

	it("ignores an unpublished port and reports a missing or out-of-range host port from the schema", () => {
		expect(publishIssues(form({ ports: [port("8080", { hostPort: "443" })] }))).toEqual([]);
		const blank = buildSpec(form({ ports: [port("8080", { publish: true })] }));
		expect(blank.ok === false && blank.issues.map((i) => i.path)).toContain(
			"ports.0.publish.hostPort",
		);
		const high = buildSpec(form({ ports: [port("8080", { publish: true, hostPort: "70000" })] }));
		expect(high.ok === false && high.issues.map((i) => i.path)).toContain(
			"ports.0.publish.hostPort",
		);
	});

	it("notes the Kubernetes NodePort range and the privileged limit", () => {
		expect(nodePortProblem(30080)).toBeNull();
		expect(nodePortProblem(8080)).toMatch(/30000 and 32767/);
		expect(hostPortWarnings(8080, { privilegedAllowed: false, kubernetes: true })).toHaveLength(1);
		expect(hostPortWarnings(30080, { privilegedAllowed: false, kubernetes: true })).toEqual([]);
		expect(
			hostPortWarnings(80, { privilegedAllowed: false, kubernetes: false })[0]?.message,
		).toMatch(/below 1024/);
		expect(hostPortWarnings(80, { privilegedAllowed: undefined, kubernetes: false })).toEqual([]);
	});
});

describe("certificates", () => {
	const cert = {
		name: "wildcard",
		commonName: "*.halloran.supply",
		subjects: ["*.halloran.supply", "halloran.supply"],
		status: "valid" as const,
		daysLeft: 200,
	};

	it("covers exact names and one-label wildcards only", () => {
		expect(certificateCovers(cert, "shop.halloran.supply")).toBe(true);
		expect(certificateCovers(cert, "Halloran.Supply")).toBe(true);
		expect(certificateCovers(cert, "a.b.halloran.supply")).toBe(false);
		expect(certificateCovers(cert, "halloran.example")).toBe(false);
		expect(
			certificateCovers({ subjects: [], commonName: "api.halloran.supply" }, "api.halloran.supply"),
		).toBe(true);
		expect(certificateCovers({ subjects: [], commonName: null }, "api.halloran.supply")).toBe(
			false,
		);
	});

	it("warns about a host that is not covered, an expiring and an expired certificate", () => {
		expect(certificateWarnings(cert, "shop.halloran.supply")).toEqual([]);
		expect(certificateWarnings(cert, "other.example")).toEqual([
			"wildcard does not list other.example. Browsers will show a certificate error.",
		]);
		expect(certificateWarnings({ ...cert, status: "expiring", daysLeft: 6.4 }, "")).toEqual([
			"wildcard expires in 6 days.",
		]);
		expect(certificateWarnings({ ...cert, status: "expired", daysLeft: -2 }, "")).toEqual([
			"wildcard has expired. Upload a renewed certificate.",
		]);
	});
});

describe("wildcard domains", () => {
	it("turns the toggle into the host and back", () => {
		expect(isWildcardHost("*.shop.example.com")).toBe(true);
		expect(isWildcardHost("shop.example.com")).toBe(false);
		expect(withWildcard("shop.example.com", true)).toBe("*.shop.example.com");
		expect(withWildcard("*.shop.example.com", true)).toBe("*.shop.example.com");
		expect(withWildcard(" *.shop.example.com ", false)).toBe("shop.example.com");
		expect(withWildcard("", true)).toBe("*.");
	});

	it("hints at what a domain still needs for its certificate", () => {
		const base = {
			wildcard: false,
			https: true,
			hasProviders: true,
			providerId: "",
			certificateId: "",
		};
		expect(dnsProviderHint(base)).toBeNull();
		expect(dnsProviderHint({ ...base, hasProviders: false })).toContain("No DNS providers yet");
		expect(dnsProviderHint({ ...base, wildcard: true })).toContain(
			"needs a DNS provider or a custom certificate",
		);
		expect(dnsProviderHint({ ...base, wildcard: true, hasProviders: false })).toContain(
			"No DNS provider exists yet",
		);
		expect(dnsProviderHint({ ...base, wildcard: true, certificateId: "crt_1" })).toBeNull();
		expect(dnsProviderHint({ ...base, providerId: "dns_1", https: false })).toContain(
			"Turn HTTPS on",
		);
	});
});
