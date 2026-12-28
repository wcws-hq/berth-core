import { volumeName } from "@wcws/runtime";
import { isAppError } from "@wcws/shared";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { certificateEntries, certificateFileNames, validateCertificates } from "../src/certs";
import { configVolumes } from "../src/config-volumes";
import {
	buildContainerOptions,
	buildHostConfig,
	hasPublishedPorts,
	refOf,
	workloadConfigHash,
} from "../src/container-spec";
import { DockerRuntime } from "../src/runtime";
import { CERT_A, CERT_B, KEY_A, KEY_B } from "./cert-fixtures";
import { desiredWorkload } from "./fixtures";

const HASH = `$2y$10$${"b".repeat(53)}`;
const SECRET_FILE = "super-secret-config-content-9f3a";
const PLAIN_FILE = "plain-config-content";

describe("published ports", () => {
	const published = desiredWorkload({
		spec: {
			ports: [
				{ container: 80, publish: { hostPort: 18080 } },
				{ container: 53, protocol: "udp", publish: { hostPort: 18053, bindAddress: "10.0.0.5" } },
				{ container: 9000 },
			],
		},
	});

	it("binds to loopback by default and to the requested address otherwise", () => {
		const host = buildHostConfig(published);
		expect(host.PortBindings).toEqual({
			"80/tcp": [{ HostIp: "127.0.0.1", HostPort: "18080" }],
			"53/udp": [{ HostIp: "10.0.0.5", HostPort: "18053" }],
		});
		expect(host.PublishAllPorts).toBe(false);
	});

	it("exposes every container port and leaves unpublished ones unbound", () => {
		const options = buildContainerOptions(published, 0);
		expect(Object.keys(options.ExposedPorts ?? {}).sort()).toEqual([
			"53/udp",
			"80/tcp",
			"9000/tcp",
		]);
		expect(options.HostConfig?.PortBindings?.["9000/tcp"]).toBeUndefined();
	});

	it("omits PortBindings entirely without published ports", () => {
		expect(buildHostConfig(desiredWorkload()).PortBindings).toBeUndefined();
		expect(hasPublishedPorts(desiredWorkload().spec)).toBe(false);
		expect(hasPublishedPorts(published.spec)).toBe(true);
	});

	it("is part of the config hash", () => {
		const moved = desiredWorkload({
			spec: { ports: [{ container: 80, publish: { hostPort: 18081 } }] },
		});
		const first = desiredWorkload({
			spec: { ports: [{ container: 80, publish: { hostPort: 18080 } }] },
		});
		const bound = desiredWorkload({
			spec: { ports: [{ container: 80, publish: { hostPort: 18080, bindAddress: "0.0.0.0" } }] },
		});
		const hashes = new Set([first, moved, bound, desiredWorkload()].map(workloadConfigHash));
		expect(hashes.size).toBe(4);
	});
});

describe("config mounts", () => {
	const mounts = [
		{
			mountPath: "/etc/app",
			files: [
				{ name: "app.conf", content: PLAIN_FILE, secret: false },
				{ name: "token", content: SECRET_FILE, secret: true },
			],
		},
		{ mountPath: "/etc/other", files: [{ name: "o.conf", content: "o", secret: false }] },
	];
	const desired = desiredWorkload({ spec: { configMounts: mounts } });
	const volumes = configVolumes(desired, refOf(desired));

	it("names one content-addressed volume per mount and labels it for cleanup", () => {
		expect(volumes).toHaveLength(2);
		const ref = refOf(desired);
		expect(volumes[0]?.name).toMatch(/^wcws-wcwstest-shop-dev-[0-9a-f]{6}-web-cfg-0-[0-9a-f]{8}$/);
		expect(volumes[0]?.name).toBe(volumeName(ref, `cfg-0-${volumes[0]?.name.slice(-8)}`));
		expect(volumes[1]?.name).toContain("-cfg-1-");
		expect(volumes[0]?.labels).toMatchObject({
			"wcws.io/managed": "true",
			"wcws.io/workload-id": desired.workloadId,
			"wcws.io/org": "wcwstest",
			"wcws.io/project": "shop",
			"wcws.io/environment": "dev",
			"wcws.io/config-mount": "0",
		});
	});

	it("never puts file content or a name derived from it other than the short hash in labels", () => {
		const text = JSON.stringify(volumes.map((v) => v.labels));
		expect(text).not.toContain(SECRET_FILE);
		expect(text).not.toContain(PLAIN_FILE);
	});

	it("mounts the volumes read-only at the mount path", () => {
		const host = buildHostConfig(desired);
		for (const [i, v] of volumes.entries()) {
			expect(host.Mounts).toContainEqual({
				Type: "volume",
				Source: v.name,
				Target: mounts[i]?.mountPath,
				ReadOnly: true,
			});
		}
	});

	it("writes flat files 0440, owned by the workload user", () => {
		expect(volumes[0]?.entries).toMatchObject([
			{ type: "file", name: "app.conf", mode: 0o440, uid: 10001, gid: 10001 },
			{ type: "file", name: "token", mode: 0o440, uid: 10001, gid: 10001 },
		]);
	});

	it("rolls the workload on a content change but not on a file order change", () => {
		const changed = desiredWorkload({
			spec: {
				configMounts: [
					{
						...mounts[0],
						files: [{ name: "app.conf", content: "different", secret: false }, mounts[0]?.files[1]],
					},
					mounts[1],
				],
			},
		});
		expect(configVolumes(changed, refOf(changed))[0]?.name).not.toBe(volumes[0]?.name);
		expect(workloadConfigHash(changed)).not.toBe(workloadConfigHash(desired));
		const reordered = desiredWorkload({
			spec: {
				configMounts: [{ ...mounts[0], files: [...(mounts[0]?.files ?? [])].reverse() }, mounts[1]],
			},
		});
		expect(configVolumes(reordered, refOf(reordered))[0]?.name).toBe(volumes[0]?.name);
		expect(configVolumes(desired, refOf(desired))[1]?.name).toBe(volumes[1]?.name);
	});

	it("keeps content out of the container labels and the config hash material", () => {
		const options = buildContainerOptions(desired, 0);
		const labels = JSON.stringify(options.Labels);
		expect(labels).not.toContain(SECRET_FILE);
		expect(labels).not.toContain(PLAIN_FILE);
		expect(JSON.stringify(options)).not.toContain(SECRET_FILE);
	});
});

describe("routing label and hash", () => {
	const domains = [{ host: "app.example.com", port: 80, https: true, certificateId: "c1" }];
	const secure = desiredWorkload({
		spec: {
			domains,
			redirects: [{ fromHost: "old.example.com", toUrl: "https://app.example.com/" }],
			wwwRedirect: "to-root",
		},
		top: {
			basicAuth: { users: [{ username: "alice", hash: HASH }] },
			certificates: [{ id: "c1", certificatePem: CERT_A, privateKeyPem: KEY_A }],
		},
	});

	it("carries rules, hashes and certificate paths but no key material", () => {
		const label = buildContainerOptions(secure, 0).Labels?.["wcws.io/routing"] ?? "";
		const routing = JSON.parse(label) as {
			redirects: { fromHost: string }[];
			basicAuth: { users: { username: string; hash: string }[] };
			certificates: Record<string, { certFile: string; keyFile: string }>;
		};
		expect(routing.redirects.map((r) => r.fromHost)).toEqual([
			"old.example.com",
			"www.app.example.com",
		]);
		expect(routing.basicAuth.users).toEqual([{ username: "alice", hash: HASH }]);
		const names = certificateFileNames({ id: "c1", certificatePem: CERT_A, privateKeyPem: KEY_A });
		expect(routing.certificates.c1?.keyFile.endsWith(names.key)).toBe(true);
		expect(label).not.toContain("PRIVATE KEY");
		expect(label).not.toContain(KEY_A.split("\n")[1] ?? "x");
		expect(JSON.stringify(buildContainerOptions(secure, 0))).not.toContain("PRIVATE KEY");
	});

	it("does not change the label or hash of a workload without the new fields", () => {
		const plain = desiredWorkload({ spec: { domains: [{ host: "a.localhost", port: 80 }] } });
		const label = buildContainerOptions(plain, 0).Labels?.["wcws.io/routing"];
		expect(JSON.parse(label ?? "{}")).toEqual({
			domains: [{ host: "a.localhost", port: 80, path: "/", https: true }],
		});
		expect(Object.keys(JSON.parse(label ?? "{}"))).toEqual(["domains"]);
	});

	it("changes the hash when a certificate is rotated or the credentials change", () => {
		const rotated = desiredWorkload({
			spec: { domains, redirects: secure.spec.redirects, wwwRedirect: "to-root" },
			top: {
				basicAuth: secure.basicAuth,
				certificates: [{ id: "c1", certificatePem: CERT_B, privateKeyPem: KEY_B }],
			},
		});
		expect(workloadConfigHash(rotated)).not.toBe(workloadConfigHash(secure));
		const other = desiredWorkload({
			spec: { domains, redirects: secure.spec.redirects, wwwRedirect: "to-root" },
			top: {
				basicAuth: { users: [{ username: "alice", hash: `$2y$10$${"c".repeat(53)}` }] },
				certificates: secure.certificates,
			},
		});
		expect(workloadConfigHash(other)).not.toBe(workloadConfigHash(secure));
	});

	it("leaves redirects and auth out of an internal workload's label", () => {
		const internal = desiredWorkload({
			spec: { domains, exposure: "internal" },
			top: { basicAuth: { users: [{ username: "alice", hash: HASH }] } },
		});
		expect(buildContainerOptions(internal, 0).Labels?.["wcws.io/routing"]).toBe("");
	});
});

describe("certificate validation", () => {
	const good = { id: "c1", certificatePem: CERT_A, privateKeyPem: KEY_A };

	it("accepts a matching, unexpired pair", () => {
		expect(() => validateCertificates([good])).not.toThrow();
	});

	it("refuses a key that does not belong to the certificate without echoing it", () => {
		const bad = { ...good, privateKeyPem: KEY_B };
		let message = "";
		try {
			validateCertificates([bad]);
		} catch (err) {
			message = err instanceof Error ? err.message : "";
		}
		expect(message).toMatch(/does not match certificate c1/);
		expect(message).not.toContain("PRIVATE KEY");
	});

	it("refuses an expired certificate and unreadable PEM", () => {
		expect(() => validateCertificates([good], Date.UTC(2200, 0, 1))).toThrow(/expired/);
		const garbage = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
		expect(() => validateCertificates([{ ...good, certificatePem: garbage }])).toThrow(
			/not a valid/,
		);
		const badKey = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n";
		expect(() => validateCertificates([{ ...good, privateKeyPem: badKey }])).toThrow(
			/could not be read/,
		);
	});

	it("writes a private directory and 0600 files for the proxy user", () => {
		const entries = certificateEntries(refOf(desiredWorkload()), [good]);
		expect(entries[0]).toMatchObject({ type: "dir", mode: 0o700, uid: 65532, gid: 65532 });
		expect(entries.slice(1).map((e) => [e.type, e.mode, e.uid, e.gid])).toEqual([
			["file", 0o600, 65532, 65532],
			["file", 0o600, 65532, 65532],
		]);
		const names = certificateFileNames(good);
		expect(entries.map((e) => e.name.split("/").at(-1))).toContain(names.key);
	});
});

/** A docker object that fails the test if anything uses it: every refusal below must happen before. */
const untouchable = new Proxy(
	{},
	{
		get() {
			throw new Error("the engine must not be reached");
		},
	},
) as Docker;

describe("apply() refusals", () => {
	const runtime = new DockerRuntime({ dataDir: "/nonexistent-wcws-test", docker: untouchable });
	const messages: string[] = [];
	const hooks = {
		onProgress: (m: string) => messages.push(m),
		signal: new AbortController().signal,
	};
	const policyOn = {
		allowPublishedPorts: true,
		allowAllInterfaces: false,
		allowPrivilegedPorts: false,
	};

	async function refusal(desired: ReturnType<typeof desiredWorkload>) {
		const err = await runtime.apply(desired, hooks).then(
			() => undefined,
			(e: unknown) => e,
		);
		if (!isAppError(err)) throw new Error(`expected a refusal, got ${String(err)}`);
		return err;
	}

	it("refuses a published port when the policy is off", async () => {
		const err = await refusal(
			desiredWorkload({ spec: { ports: [{ container: 80, publish: { hostPort: 18080 } }] } }),
		);
		expect(err.code).toBe("POLICY_VIOLATION");
		expect(JSON.stringify(err.details)).toContain("ports.0.publish");
	});

	it("refuses a reserved host port even when the policy allows publishing", async () => {
		const err = await refusal(
			desiredWorkload({
				spec: { ports: [{ container: 80, publish: { hostPort: 5432 } }] },
				top: { publishPolicy: policyOn },
			}),
		);
		expect(err.code).toBe("POLICY_VIOLATION");
		expect(err.message).toMatch(/PostgreSQL/);
	});

	it("refuses a non-loopback bind without allowAllInterfaces", async () => {
		const err = await refusal(
			desiredWorkload({
				spec: { ports: [{ container: 80, publish: { hostPort: 18080, bindAddress: "0.0.0.0" } }] },
				top: { publishPolicy: policyOn },
			}),
		);
		expect(err.code).toBe("POLICY_VIOLATION");
	});

	it("refuses more than one replica with a published port", async () => {
		const err = await refusal(
			desiredWorkload({
				spec: { replicas: 2, ports: [{ container: 80, publish: { hostPort: 18080 } }] },
				top: { publishPolicy: policyOn },
			}),
		);
		expect(err.code).toBe("BAD_REQUEST");
		expect(err.message).toMatch(/one replica/);
	});

	it("refuses a certificate whose key does not match, before touching the engine", async () => {
		const err = await refusal(
			desiredWorkload({
				spec: { domains: [{ host: "app.example.com", port: 80, certificateId: "c1" }] },
				top: { certificates: [{ id: "c1", certificatePem: CERT_A, privateKeyPem: KEY_B }] },
			}),
		);
		expect(err.code).toBe("BAD_REQUEST");
		expect(err.message).toMatch(/does not match/);
		expect(JSON.stringify(err)).not.toContain("PRIVATE KEY");
	});

	it("refuses a domain whose certificate was not delivered and an unused delivered one", async () => {
		const missing = await refusal(
			desiredWorkload({
				spec: { domains: [{ host: "app.example.com", port: 80, certificateId: "c1" }] },
			}),
		);
		expect(JSON.stringify(missing.details)).toContain("CERTIFICATE_NOT_DELIVERED");
		const unused = await refusal(
			desiredWorkload({
				spec: { domains: [{ host: "app.example.com", port: 80 }] },
				top: { certificates: [{ id: "c1", certificatePem: CERT_A, privateKeyPem: KEY_A }] },
			}),
		);
		expect(JSON.stringify(unused.details)).toContain("CERTIFICATE_UNUSED");
	});

	it("refuses redirect loops", async () => {
		const err = await refusal(
			desiredWorkload({
				spec: {
					domains: [{ host: "a.example.com", port: 80 }],
					redirects: [
						{ fromHost: "a.example.com", toUrl: "https://b.example.com/" },
						{ fromHost: "b.example.com", toUrl: "https://a.example.com/" },
					],
				},
			}),
		);
		expect(err.code).toBe("POLICY_VIOLATION");
	});

	it("never reports secret material in messages", async () => {
		const err = await refusal(
			desiredWorkload({
				spec: {
					ports: [{ container: 80, publish: { hostPort: 18080 } }],
					configMounts: [
						{
							mountPath: "/etc/app",
							files: [{ name: "token", content: SECRET_FILE, secret: true }],
						},
					],
				},
				top: { basicAuth: { users: [{ username: "alice", hash: HASH }] } },
			}),
		);
		expect(JSON.stringify(err)).not.toContain(SECRET_FILE);
		expect(messages.join("\n")).not.toContain(SECRET_FILE);
	});
});
