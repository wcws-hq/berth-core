import { describe, expect, it } from "vitest";
import {
	BCRYPT_HASH_RE,
	CONFIG_MOUNTS_MAX_BYTES,
	DesiredWorkloadSchema,
	effectiveRedirects,
	evaluateDesiredWorkload,
	evaluateServiceSpecPolicy,
	findRedirectLoops,
	type PolicyContext,
	parseRedirectTarget,
	ServiceSpecSchema,
	type Violation,
} from "../src";

const spec = (over: Record<string, unknown> = {}) =>
	ServiceSpecSchema.parse({
		source: { type: "image", image: "nginx:1.27.2" },
		nodeId: "nod_1",
		ports: [{ container: 80 }],
		...over,
	});
const codes = (v: Violation[]) => v.map((x) => x.code);
const find = (v: Violation[], code: string) => v.find((x) => x.code === code);
const PUBLISH_OK: PolicyContext = { allowPublishedPorts: true };

describe("redirect targets", () => {
	it("accepts plain http and https URLs and normalizes the host case", () => {
		expect(parseRedirectTarget("https://example.com")).toMatchObject({
			host: "example.com",
			path: "/",
			port: null,
		});
		expect(parseRedirectTarget("http://a.example.com:8080/x/y?z=1")).toMatchObject({
			port: 8080,
			path: "/x/y",
			query: "?z=1",
		});
		const parsed = ServiceSpecSchema.parse({
			source: { type: "image", image: "a:1" },
			nodeId: "n",
			redirects: [{ toUrl: "HTTPS://Example.COM/Path" }],
		});
		expect(parsed.redirects[0]?.toUrl).toBe("https://example.com/Path");
		expect(parsed.redirects[0]).toMatchObject({ permanent: true, preservePath: false });
	});

	it("rejects credentials, other schemes, fragments, quotes, dollars and backticks", () => {
		for (const bad of [
			"https://user:pw@example.com/",
			"https://user@example.com/",
			"ftp://example.com/",
			"javascript:alert(1)",
			"//example.com/",
			"https://example.com/#frag",
			"https://example.com/a b",
			"https://example.com/a`b",
			'https://example.com/a"b',
			"https://example.com/$1",
			"https://example.com/a(b)",
			"https://example.com/a\\b",
			"https://exa_mple.com/",
			"https://example.com:99999/",
			"https://example.com:0/",
			`https://example.com/${"a".repeat(2100)}`,
		]) {
			expect(typeof parseRedirectTarget(bad), bad).toBe("string");
			expect(
				ServiceSpecSchema.safeParse({
					source: { type: "image", image: "a:1" },
					nodeId: "n",
					redirects: [{ toUrl: bad }],
				}).success,
				bad,
			).toBe(false);
		}
	});

	it("keeps redirect paths and hosts inside the route character sets", () => {
		const parse = (r: Record<string, unknown>) =>
			ServiceSpecSchema.safeParse({
				source: { type: "image", image: "a:1" },
				nodeId: "n",
				redirects: [{ toUrl: "https://b.example.com/", ...r }],
			}).success;
		expect(parse({ fromHost: "a.example.com", fromPath: "/old" })).toBe(true);
		expect(parse({ fromHost: "a.example.com`) || Host(`x" })).toBe(false);
		expect(parse({ fromPath: "/a`)" })).toBe(false);
		expect(parse({ fromPath: "relative" })).toBe(false);
	});
});

describe("effective redirects", () => {
	it("expands a rule without a host to every domain host", () => {
		const s = spec({
			domains: [
				{ host: "a.example.com", port: 80 },
				{ host: "b.example.com", port: 80, https: false },
			],
			redirects: [{ toUrl: "https://c.example.com/" }],
		});
		const rules = effectiveRedirects(s);
		expect(rules.map((r) => [r.fromHost, r.secure])).toEqual([
			["a.example.com", true],
			["b.example.com", false],
		]);
	});

	it("generates the www counterpart that keeps the path", () => {
		const toRoot = effectiveRedirects(
			spec({ domains: [{ host: "example.com", port: 80, path: "/app" }], wwwRedirect: "to-root" }),
		);
		expect(toRoot).toEqual([
			expect.objectContaining({
				origin: "www",
				fromHost: "www.example.com",
				fromPath: "/app",
				toUrl: "https://example.com/app",
				preservePath: true,
				permanent: true,
			}),
		]);
		const toWww = effectiveRedirects(
			spec({
				domains: [
					{ host: "www.example.com", port: 80 },
					{ host: "example.com", port: 80 },
				],
				wwwRedirect: "to-www",
			}),
		);
		expect(toWww.filter((r) => r.origin === "www").map((r) => [r.fromHost, r.toUrl])).toEqual([
			["example.com", "https://www.example.com"],
		]);
		expect(
			effectiveRedirects(
				spec({
					domains: [
						{ host: "localhost", port: 80 },
						{ host: "10.0.0.1", port: 80 },
					],
					wwwRedirect: "to-root",
				}),
			),
		).toEqual([]);
	});

	it("finds self redirects and cycles but not chains", () => {
		const loopSelf = effectiveRedirects(
			spec({
				domains: [{ host: "a.example.com", port: 80 }],
				redirects: [{ toUrl: "https://a.example.com/x" }],
			}),
		);
		expect(findRedirectLoops(loopSelf)).toEqual([0]);
		const cycle = effectiveRedirects(
			spec({
				domains: [{ host: "a.example.com", port: 80 }],
				redirects: [
					{ fromHost: "a.example.com", fromPath: "/one", toUrl: "https://b.example.com/two" },
					{ fromHost: "b.example.com", fromPath: "/two", toUrl: "https://a.example.com/one" },
				],
			}),
		);
		expect(findRedirectLoops(cycle)).toEqual([0, 1]);
		const chain = effectiveRedirects(
			spec({
				domains: [{ host: "a.example.com", port: 80 }],
				redirects: [
					{ fromHost: "old.example.com", toUrl: "https://mid.example.com/" },
					{ fromHost: "mid.example.com", toUrl: "https://a.example.com/" },
				],
			}),
		);
		expect(findRedirectLoops(chain)).toEqual([]);
		// A redirect to a path outside its own prefix is not a loop.
		const outside = effectiveRedirects(
			spec({
				domains: [{ host: "a.example.com", port: 80 }],
				redirects: [
					{ fromHost: "a.example.com", fromPath: "/old", toUrl: "https://a.example.com/new" },
				],
			}),
		);
		expect(findRedirectLoops(outside)).toEqual([]);
	});
});

describe("routing policy", () => {
	it("reports a redirect loop on the offending field and a www loop on wwwRedirect", () => {
		const v = evaluateServiceSpecPolicy(
			spec({
				domains: [{ host: "a.example.com", port: 80 }],
				redirects: [{ toUrl: "https://a.example.com/" }],
			}),
		);
		expect(find(v, "REDIRECT_LOOP")?.path).toBe("redirects.0.toUrl");
		const www = evaluateServiceSpecPolicy(
			spec({
				domains: [{ host: "example.com", port: 80 }],
				wwwRedirect: "to-root",
				redirects: [{ fromHost: "example.com", toUrl: "https://www.example.com/" }],
			}),
		);
		expect(codes(www)).toContain("REDIRECT_LOOP");
	});

	it("flags missing hosts, duplicates, a query with preservePath and a pointless www setting", () => {
		const v = evaluateServiceSpecPolicy(
			spec({
				redirects: [
					{ toUrl: "https://x.example.com/" },
					{ fromHost: "a.example.com", toUrl: "https://x.example.com/?q=1", preservePath: true },
					{ fromHost: "a.example.com", toUrl: "https://y.example.com/" },
				],
				wwwRedirect: "to-www",
			}),
		);
		expect(find(v, "REDIRECT_NO_HOST")?.path).toBe("redirects.0.fromHost");
		expect(find(v, "REDIRECT_PRESERVE_QUERY")?.path).toBe("redirects.1.preservePath");
		expect(find(v, "REDIRECT_DUPLICATE")?.path).toBe("redirects.2.fromHost");
		expect(find(v, "WWW_REDIRECT_NOTHING_TO_DO")?.severity).toBe("warn");
	});

	it("warns about basic auth without domains and requires https for a certificate", () => {
		const auth = { users: [{ username: "ops", secretName: "OPS_PW" }] };
		expect(
			find(evaluateServiceSpecPolicy(spec({ basicAuth: auth })), "BASIC_AUTH_NO_DOMAINS")?.severity,
		).toBe("warn");
		expect(
			codes(
				evaluateServiceSpecPolicy(
					spec({ basicAuth: auth, domains: [{ host: "a.example.com", port: 80 }] }),
				),
			),
		).not.toContain("BASIC_AUTH_NO_DOMAINS");
		const v = evaluateServiceSpecPolicy(
			spec({
				domains: [{ host: "a.example.com", port: 80, https: false, certificateId: "crt_1" }],
			}),
		);
		expect(find(v, "CERTIFICATE_REQUIRES_HTTPS")?.path).toBe("domains.0.certificateId");
	});

	it("rejects duplicate users and unsafe user names", () => {
		const parse = (users: unknown[]) =>
			ServiceSpecSchema.safeParse({
				source: { type: "image", image: "a:1" },
				nodeId: "n",
				basicAuth: { users },
			}).success;
		expect(
			parse([
				{ username: "a", secretName: "S" },
				{ username: "a", secretName: "T" },
			]),
		).toBe(false);
		expect(parse([{ username: "a:b", secretName: "S" }])).toBe(false);
		expect(parse([{ username: "ops", secretName: "S" }])).toBe(true);
		expect(parse([])).toBe(false);
	});
});

describe("published port policy", () => {
	const publish = (hostPort: number, extra: Record<string, unknown> = {}) =>
		spec({ ports: [{ container: 80, publish: { hostPort, ...extra } }] });
	it("is off unless the policy allows it", () => {
		expect(find(evaluateServiceSpecPolicy(publish(9000)), "PUBLISH_DISABLED")?.path).toBe(
			"ports.0.publish",
		);
		expect(evaluateServiceSpecPolicy(publish(9000), PUBLISH_OK)).toEqual([]);
	});
	it("blocks platform, Docker and Kubernetes system ports whatever the flags say", () => {
		const all: PolicyContext = {
			allowPublishedPorts: true,
			allowPublishOnAllInterfaces: true,
			allowPrivilegedHostPorts: true,
		};
		for (const port of [80, 443, 4100, 4443, 5432, 8080, 8088, 8443, 2375, 6443, 10250]) {
			expect(
				find(evaluateServiceSpecPolicy(publish(port), all), "PUBLISH_PORT_RESERVED")?.path,
				String(port),
			).toBe("ports.0.publish.hostPort");
		}
	});
	it("needs the privileged flag below 1024 and the all-interfaces flag off loopback", () => {
		expect(
			find(evaluateServiceSpecPolicy(publish(600), PUBLISH_OK), "PUBLISH_PRIVILEGED_PORT")?.path,
		).toBe("ports.0.publish.hostPort");
		expect(
			evaluateServiceSpecPolicy(publish(600), { ...PUBLISH_OK, allowPrivilegedHostPorts: true }),
		).toEqual([]);
		expect(
			find(
				evaluateServiceSpecPolicy(publish(9000, { bindAddress: "0.0.0.0" }), PUBLISH_OK),
				"PUBLISH_BIND_DENIED",
			)?.path,
		).toBe("ports.0.publish.bindAddress");
		expect(
			evaluateServiceSpecPolicy(publish(9000, { bindAddress: "127.0.0.1" }), PUBLISH_OK),
		).toEqual([]);
		expect(
			evaluateServiceSpecPolicy(publish(9000, { bindAddress: "0.0.0.0" }), {
				...PUBLISH_OK,
				allowPublishOnAllInterfaces: true,
			}),
		).toEqual([]);
	});
	it("catches two entries on the same host port and protocol", () => {
		const s = spec({
			ports: [
				{ container: 80, publish: { hostPort: 9000 } },
				{ container: 81, publish: { hostPort: 9000 } },
				{ container: 82, protocol: "udp", publish: { hostPort: 9000 } },
			],
		});
		const dup = evaluateServiceSpecPolicy(s, PUBLISH_OK).filter(
			(v) => v.code === "PUBLISH_DUPLICATE",
		);
		expect(dup.map((v) => v.path)).toEqual(["ports.1.publish.hostPort"]);
	});
	it("rejects malformed bind addresses", () => {
		expect(
			ServiceSpecSchema.safeParse({
				source: { type: "image", image: "a:1" },
				nodeId: "n",
				ports: [{ container: 80, publish: { hostPort: 9000, bindAddress: "localhost" } }],
			}).success,
		).toBe(false);
		expect(
			ServiceSpecSchema.safeParse({
				source: { type: "image", image: "a:1" },
				nodeId: "n",
				ports: [{ container: 80, publish: { hostPort: 70000 } }],
			}).success,
		).toBe(false);
	});
});

describe("config mounts", () => {
	const mount = (mountPath: string, files: unknown[] = [{ name: "a.conf", content: "x" }]) => ({
		mountPath,
		files,
	});
	it("validates file names, uniqueness and the secret reference shape", () => {
		const parse = (m: unknown) =>
			ServiceSpecSchema.safeParse({
				source: { type: "image", image: "a:1" },
				nodeId: "n",
				configMounts: [m],
			}).success;
		expect(parse(mount("/etc/app"))).toBe(true);
		for (const name of ["../x", "a/b", ".", "..", "a b", "", "x".repeat(129)]) {
			expect(parse(mount("/etc/app", [{ name, content: "x" }])), name).toBe(false);
		}
		expect(
			parse(
				mount("/etc/app", [
					{ name: "a", content: "1" },
					{ name: "a", content: "2" },
				]),
			),
		).toBe(false);
		expect(parse(mount("/etc/app", [{ name: "k", secret: true, secretName: "KEY" }]))).toBe(true);
		expect(parse(mount("/etc/app", [{ name: "k", secret: true, content: "plain" }]))).toBe(false);
		expect(parse(mount("/etc/../x"))).toBe(false);
		expect(parse(mount("/etc/app", []))).toBe(false);
	});
	it("refuses forbidden prefixes, overlap with volumes and other mounts, and oversize content", () => {
		const v = evaluateServiceSpecPolicy(
			spec({
				volumes: [{ name: "data", mountPath: "/var/lib/app" }],
				configMounts: [
					mount("/proc/x"),
					mount("/var/lib/app/conf"),
					mount("/etc/a"),
					mount("/etc/a/b"),
				],
			}),
		);
		expect(v.filter((x) => x.code === "CONFIG_MOUNT_FORBIDDEN_PATH").map((x) => x.path)).toEqual([
			"configMounts.0.mountPath",
		]);
		expect(v.filter((x) => x.code === "CONFIG_MOUNT_PATH_CONFLICT").map((x) => x.path)).toEqual([
			"configMounts.1.mountPath",
			"configMounts.3.mountPath",
		]);
		const big = evaluateServiceSpecPolicy(
			spec({
				configMounts: [
					mount("/etc/a", [
						{ name: "a", content: "x".repeat(CONFIG_MOUNTS_MAX_BYTES - 10) },
						{ name: "b", content: "y".repeat(20) },
					]),
				],
			}),
		);
		expect(find(big, "CONFIG_MOUNT_TOO_LARGE")?.path).toBe("configMounts");
		// Multi-byte text counts in bytes.
		const wide = evaluateServiceSpecPolicy(
			spec({
				configMounts: [
					mount("/etc/a", [{ name: "a", content: "é".repeat(CONFIG_MOUNTS_MAX_BYTES / 2 + 1) }]),
				],
			}),
		);
		expect(codes(wide)).toContain("CONFIG_MOUNT_TOO_LARGE");
	});
});

describe("desired workload", () => {
	const hash = `$2b$10$${"a".repeat(53)}`;
	const workload = (over: Record<string, unknown> = {}) =>
		DesiredWorkloadSchema.parse({
			workloadId: "svc_1",
			revisionId: "rev_1",
			orgSlug: "acme",
			projectSlug: "shop",
			environmentSlug: "prod",
			name: "web",
			image: "nginx:1.27.2",
			spec: spec({ domains: [{ host: "a.example.com", port: 80, certificateId: "crt_1" }] }),
			...over,
		});
	const cert = {
		id: "crt_1",
		certificatePem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
		privateKeyPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
	};

	it("defaults the new fields so older commands still parse", () => {
		const w = DesiredWorkloadSchema.parse({
			workloadId: "svc_1",
			revisionId: "rev_1",
			orgSlug: "acme",
			projectSlug: "shop",
			environmentSlug: "prod",
			name: "web",
			image: "nginx:1.27.2",
			spec: {
				replicas: 1,
				env: {},
				ports: [],
				resources: { cpuMillis: 500, memoryMiB: 512 },
				volumes: [],
				domains: [],
				strategy: {},
				security: {},
				exposure: "public",
			},
		});
		expect(w.certificates).toEqual([]);
		expect(w.basicAuth).toBeUndefined();
		expect(w.spec.configMounts).toEqual([]);
		expect(w.publishPolicy).toEqual({
			allowPublishedPorts: false,
			allowAllInterfaces: false,
			allowPrivilegedPorts: false,
		});
	});

	it("only accepts bcrypt hashes for basic auth and rejects weak or foreign hash formats", () => {
		expect(BCRYPT_HASH_RE.test(hash)).toBe(true);
		expect(
			workload({ basicAuth: { users: [{ username: "ops", hash }] }, certificates: [cert] })
				.basicAuth?.users,
		).toHaveLength(1);
		for (const bad of [
			"plaintext-password",
			`{SHA}${"a".repeat(28)}`,
			"$apr1$abc$def",
			`$2b$03$${"a".repeat(53)}`,
			`$2b$10$${"a".repeat(52)}`,
		]) {
			expect(
				() => workload({ basicAuth: { users: [{ username: "ops", hash: bad }] } }),
				bad,
			).toThrow();
		}
	});

	it("refuses certificates that are not PEM or are encrypted", () => {
		expect(() => workload({ certificates: [{ ...cert, certificatePem: "nope" }] })).toThrow();
		expect(() =>
			workload({
				certificates: [
					{
						...cert,
						privateKeyPem:
							"-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----",
					},
				],
			}),
		).toThrow();
	});

	it("checks that delivered certificates match the domains and that nothing extra travels", () => {
		expect(codes(evaluateDesiredWorkload(workload({ certificates: [cert] })))).toEqual([]);
		expect(find(evaluateDesiredWorkload(workload()), "CERTIFICATE_NOT_DELIVERED")?.path).toBe(
			"domains.0.certificateId",
		);
		const extra = evaluateDesiredWorkload(
			workload({ certificates: [cert, { ...cert, id: "crt_2" }] }),
		);
		expect(codes(extra)).toContain("CERTIFICATE_UNUSED");
	});

	it("applies the delivered publish policy and lets a node only restrict it", () => {
		const published = spec({ ports: [{ container: 80, publish: { hostPort: 9000 } }] });
		const base = { spec: published };
		expect(codes(evaluateDesiredWorkload(workload(base)))).toContain("PUBLISH_DISABLED");
		const allowed = workload({
			...base,
			publishPolicy: {
				allowPublishedPorts: true,
				allowAllInterfaces: false,
				allowPrivilegedPorts: false,
			},
		});
		expect(evaluateDesiredWorkload(allowed)).toEqual([]);
		expect(codes(evaluateDesiredWorkload(allowed, { allowPublishedPorts: false }))).toContain(
			"PUBLISH_DISABLED",
		);
		// A node that allows more than the organization does not widen anything.
		expect(codes(evaluateDesiredWorkload(workload(base), { allowPublishedPorts: true }))).toContain(
			"PUBLISH_DISABLED",
		);
	});

	it("re-checks redirect loops and config mounts on the node", () => {
		const base = spec({
			domains: [{ host: "a.example.com", port: 80 }],
			redirects: [{ toUrl: "https://a.example.com/" }],
		});
		const looping = workload({
			spec: {
				...base,
				basicAuth: undefined,
				configMounts: [
					{ mountPath: "/sys/x", files: [{ name: "a", content: "x", secret: false }] },
				],
			},
		});
		const found = codes(evaluateDesiredWorkload(looping));
		expect(found).toContain("REDIRECT_LOOP");
		expect(found).toContain("CONFIG_MOUNT_FORBIDDEN_PATH");
	});
});
