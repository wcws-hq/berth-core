import {
	BCRYPT_HASH_RE,
	effectiveRedirects,
	REDIRECT_ROUTER_PRIORITY,
	type Redirect,
	RedirectSchema,
	type WwwRedirect,
} from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { certificateFiles } from "../src/certs";
import { buildTraefikDynamicConfig, type RoutingInput, renderTraefikYaml } from "../src/traefik";
import { CERT_A, KEY_A } from "./cert-fixtures";
import { desiredWorkload } from "./fixtures";

const d = desiredWorkload();
const ref = {
	workloadId: d.workloadId,
	orgSlug: d.orgSlug,
	projectSlug: d.projectSlug,
	environmentSlug: d.environmentSlug,
	name: d.name,
};
const HASH = `$2y$10$${"a".repeat(53)}`;
const domains = [{ host: "app.example.com", port: 80, path: "/", https: true }];

function rules(redirects: unknown[], wwwRedirect: WwwRedirect = "none", doms = domains) {
	return effectiveRedirects({
		redirects: redirects.map((r) => RedirectSchema.parse(r)),
		wwwRedirect,
		domains: doms,
	});
}

function build(extra: Partial<RoutingInput> = {}) {
	return buildTraefikDynamicConfig({
		ref,
		domains,
		httpsPort: 443,
		acme: false,
		targets: { kind: "single", servers: ["c"] },
		...extra,
	});
}

const redirectRouters = (cfg: ReturnType<typeof build>) =>
	Object.entries(cfg.http.routers).filter(([, r]) => r.service === "noop@internal");

describe("redirects", () => {
	it("renders one regex middleware per rule and a no-backend router above every domain router", () => {
		const cfg = build({
			redirects: rules([{ fromHost: "old.example.com", toUrl: "https://app.example.com/new" }]),
		});
		const found = redirectRouters(cfg);
		// A rule for a host with a https domain answers on both entrypoints.
		expect(found).toHaveLength(2);
		const [name, router] = found[0] ?? [];
		expect(router).toMatchObject({
			rule: "Host(`old.example.com`)",
			entryPoints: ["web"],
			service: "noop@internal",
			priority: REDIRECT_ROUTER_PRIORITY,
		});
		expect(name && cfg.http.middlewares[name]).toEqual({
			redirectRegex: {
				regex: "^https?://[^/]+(.*)$",
				replacement: "https://app.example.com/new",
				permanent: true,
			},
		});
		expect(cfg.http.routers[`${name}-tls`]).toBeDefined();
	});

	it("uses 302 for temporary rules", () => {
		const cfg = build({
			redirects: rules([
				{ fromHost: "o.example.com", toUrl: "https://x.example.com", permanent: false },
			]),
		});
		const mw = Object.values(cfg.http.middlewares).find((m) => "redirectRegex" in (m as object));
		expect(mw).toMatchObject({ redirectRegex: { permanent: false } });
	});

	it("escapes regex metacharacters of the path prefix literally", () => {
		const cfg = build({
			redirects: rules([
				{ fromHost: "o.example.com", fromPath: "/a.b/c$d*e+f/", toUrl: "https://x.example.com/" },
			]),
		});
		const mw = Object.values(cfg.http.middlewares).find(
			(m) => "redirectRegex" in (m as object),
		) as {
			redirectRegex: { regex: string };
		};
		expect(mw.redirectRegex.regex).toBe("^https?://[^/]+/a\\.b/c\\$d\\*e\\+f(.*)$");
		const re = new RegExp(mw.redirectRegex.regex);
		expect(re.test("https://o.example.com/a.b/c$d*e+f/x")).toBe(true);
		expect(re.test("https://o.example.com/aXb/c$d*e+f/x")).toBe(false);
		const router = redirectRouters(cfg)[0]?.[1];
		expect(router?.rule).toBe("Host(`o.example.com`) && PathPrefix(`/a.b/c$d*e+f/`)");
	});

	it("appends the request tail only with preservePath, without a doubled slash", () => {
		const cfg = build({
			redirects: rules([
				{
					fromHost: "o.example.com",
					fromPath: "/docs",
					toUrl: "https://x.example.com/v2/",
					preservePath: true,
				},
			]),
		});
		const mw = Object.values(cfg.http.middlewares).find(
			(m) => "redirectRegex" in (m as object),
		) as {
			redirectRegex: { regex: string; replacement: string };
		};
		expect(mw.redirectRegex.replacement).toBe(`https://x.example.com/v2\${1}`);
		const url = "https://o.example.com/docs/page?q=1";
		expect(url.replace(new RegExp(mw.redirectRegex.regex), "https://x.example.com/v2$1")).toBe(
			"https://x.example.com/v2/page?q=1",
		);
	});

	it("refuses preservePath with a query string in the target", () => {
		expect(() =>
			build({
				redirects: rules([
					{ fromHost: "o.example.com", toUrl: "https://x.example.com/?a=b", preservePath: true },
				]),
			}),
		).toThrow(/query string/);
	});

	it("serves plain http rules only on web and secure rules on both entrypoints", () => {
		const plain = [{ host: "p.example.com", port: 80, path: "/", https: false }];
		const cfg = build({
			domains: plain,
			redirects: rules([{ toUrl: "http://z.example.com/" }], "none", plain),
		});
		const found = redirectRouters(cfg);
		expect(found).toHaveLength(1);
		expect(found[0]?.[1].entryPoints).toEqual(["web"]);
		const secure = build({ redirects: rules([{ toUrl: "https://z.example.com/" }]) });
		const entryPoints = redirectRouters(secure).map(([, r]) => r.entryPoints[0]);
		expect(entryPoints).toEqual(["web", "websecure"]);
	});

	it("generates the www counterpart redirect to the canonical host", () => {
		const cfg = build({ redirects: rules([], "to-root") });
		const [, router] = redirectRouters(cfg)[0] ?? [];
		expect(router?.rule).toBe("Host(`www.app.example.com`)");
		const mw = Object.values(cfg.http.middlewares).find((m) => "redirectRegex" in (m as object));
		expect(mw).toMatchObject({
			redirectRegex: { replacement: `https://app.example.com\${1}`, permanent: true },
		});
	});

	it("gives the certificate resolver to redirect-only hosts when ACME is on", () => {
		const cfg = build({
			acme: true,
			redirects: rules([{ fromHost: "old.example.com", toUrl: "https://app.example.com/" }]),
		});
		const tls = redirectRouters(cfg).find(([, r]) => r.entryPoints[0] === "websecure")?.[1];
		expect(tls?.tls).toEqual({ certResolver: "letsencrypt" });
	});

	it("refuses redirect loops and a foreign target that points back at the service", () => {
		const loop = rules([
			{ fromHost: "a.example.com", toUrl: "https://b.example.com/" },
			{ fromHost: "b.example.com", toUrl: "https://a.example.com/" },
		]);
		expect(() => build({ redirects: loop })).toThrow(/loop/);
		const foreign = rules([
			{ fromHost: "a.example.com", toUrl: "https://elsewhere.example.org/x" },
		]);
		expect(() => build({ redirects: foreign })).not.toThrow();
	});

	it("re-validates rules that bypassed the schema", () => {
		const bad = (patch: Partial<Redirect> & Record<string, unknown>) => {
			const [rule] = rules([{ fromHost: "o.example.com", toUrl: "https://x.example.com/" }]);
			return build({ redirects: rule ? [{ ...rule, ...patch }] : [] });
		};
		expect(() => bad({ toUrl: "https://x.example.com/$1" })).toThrow(/valid redirect URL/);
		expect(() => bad({ toUrl: "javascript:alert(1)" })).toThrow(/valid redirect URL/);
		expect(() => bad({ fromHost: "a`) || Host(`evil" })).toThrow(/hostname/);
		expect(() => bad({ fromPath: "/x`)" })).toThrow(/not allowed/);
	});

	it("keeps output without the new fields identical", () => {
		const plain = renderTraefikYaml(build());
		expect(plain).not.toContain("redirectRegex");
		expect(plain).not.toContain("basicAuth");
		expect(plain).not.toContain("priority");
		expect(plain).not.toContain("tls:\n  certificates");
		expect(Object.keys(build())).toEqual(["http"]);
	});
});

describe("basic auth", () => {
	const basicAuth = { users: [{ username: "alice", hash: HASH }] };

	it("guards every router that serves content and none of the redirect routers", () => {
		const cfg = build({
			basicAuth,
			redirects: rules([{ fromHost: "old.example.com", toUrl: "https://app.example.com/" }]),
		});
		const auth = Object.keys(cfg.http.middlewares).find((k) => k.endsWith("-auth")) ?? "";
		expect(cfg.http.middlewares[auth]).toEqual({
			basicAuth: { users: [`alice:${HASH}`], removeHeader: true },
		});
		for (const r of Object.values(cfg.http.routers)) {
			if (r.service === "noop@internal") expect(r.middlewares).not.toContain(auth);
			else if (r.entryPoints[0] === "websecure") expect(r.middlewares).toContain(auth);
		}
		// The plain http router of a https domain keeps redirecting instead of serving.
		const web = Object.values(cfg.http.routers).find(
			(r) => r.entryPoints[0] === "web" && r.service !== "noop@internal",
		);
		expect(web?.middlewares).toHaveLength(1);
		expect(web?.middlewares[0]).toMatch(/-https$/);
	});

	it("guards the plain http router of a host that serves http", () => {
		const cfg = build({
			basicAuth,
			domains: [{ host: "x.localhost", port: 80, path: "/", https: false }],
		});
		const [router] = Object.values(cfg.http.routers);
		expect(router?.middlewares.at(-1)).toMatch(/-auth$/);
	});

	it("has no auth middleware without users and refuses malformed entries", () => {
		expect(Object.keys(build().http.middlewares).some((k) => k.endsWith("-auth"))).toBe(false);
		expect(() => build({ basicAuth: { users: [] } })).toThrow(/at least one user/);
		expect(() => build({ basicAuth: { users: [{ username: "a:b", hash: HASH }] } })).toThrow(
			/bcrypt/,
		);
		expect(() => build({ basicAuth: { users: [{ username: "a", hash: "plaintext" }] } })).toThrow(
			/bcrypt/,
		);
		expect(BCRYPT_HASH_RE.test(HASH)).toBe(true);
	});

	it("keeps the password out of the YAML by construction (only the hash is rendered)", () => {
		const yaml = renderTraefikYaml(build({ basicAuth }));
		expect(yaml).toContain(HASH);
		expect(yaml).not.toContain("secretName");
	});
});

describe("certificates", () => {
	const cert = { id: "cert_1", certificatePem: CERT_A, privateKeyPem: KEY_A };
	const files = certificateFiles(ref, cert);
	const withCert = [
		{ host: "app.example.com", port: 80, path: "/", https: true, certificateId: "cert_1" },
	];

	it("names files by content under the certificate mount", () => {
		expect(files.certFile).toMatch(/^\/etc\/traefik\/certs\/[a-z0-9-]+\/[0-9a-f]{16}\.crt$/);
		expect(files.keyFile).toMatch(/\.key$/);
		const rotated = certificateFiles(ref, { ...cert, certificatePem: `${CERT_A}\n` });
		expect(rotated.certFile).not.toBe(files.certFile);
		expect(certificateFiles(ref, cert)).toEqual(files);
	});

	it("adds tls.certificates and a router tls without a resolver for the domain", () => {
		const cfg = build({ acme: true, domains: withCert, certificates: { cert_1: files } });
		expect(cfg.tls).toEqual({ certificates: [files] });
		const tls = Object.values(cfg.http.routers).find((r) => r.entryPoints[0] === "websecure");
		expect(tls?.tls).toEqual({});
		const yaml = renderTraefikYaml(cfg);
		expect(yaml).toContain(files.certFile);
		expect(yaml).not.toContain("PRIVATE KEY");
	});

	it("still uses the resolver for domains without a certificate", () => {
		const cfg = build({
			acme: true,
			domains: [...withCert, { host: "b.example.com", port: 80, path: "/", https: true }],
			certificates: { cert_1: files },
		});
		const secure = Object.values(cfg.http.routers).filter((r) => r.entryPoints[0] === "websecure");
		expect(secure.map((r) => r.tls)).toEqual([{}, { certResolver: "letsencrypt" }]);
		expect(cfg.tls?.certificates).toHaveLength(1);
	});

	it("refuses an undelivered certificate and files outside the certificate directory", () => {
		expect(() => build({ domains: withCert })).toThrow(/was not delivered/);
		expect(() =>
			build({
				domains: withCert,
				certificates: { cert_1: { certFile: "/etc/passwd", keyFile: files.keyFile } },
			}),
		).toThrow(/outside the certificate directory/);
		expect(() =>
			build({
				domains: withCert,
				certificates: {
					cert_1: { certFile: "/etc/traefik/certs/../../x.crt", keyFile: files.keyFile },
				},
			}),
		).toThrow(/outside/);
	});

	it("redirect routers of a certificate host use the delivered certificate", () => {
		const cfg = build({
			acme: true,
			domains: withCert,
			certificates: { cert_1: files },
			redirects: rules(
				[{ fromHost: "app.example.com", fromPath: "/old", toUrl: "https://app.example.com/new" }],
				"none",
				withCert,
			),
		});
		const tls = redirectRouters(cfg).find(([, r]) => r.entryPoints[0] === "websecure")?.[1];
		expect(tls?.tls).toEqual({});
	});
});
