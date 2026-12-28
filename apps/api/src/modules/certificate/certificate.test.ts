import { auditLog, certificate, node } from "@wcws/db";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { onPlatformEvent, type PlatformEvent } from "../../events";
import { CertificateMonitor } from "./monitor";
import { chainAad, privateKeyAad } from "./service";
import { issueTestCertificate, rsaKeyPem, type TestCertificate } from "./testing";

describe("certificate module", () => {
	let h: Harness;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let outsider: Actor;
	let orgId: string;
	let nodeId: string;
	let envId: string;
	let pair: TestCertificate;
	let certId: string;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Certs");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Certs project" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Prod" })).id;
		pair = await issueTestCertificate(["shop.example.com", "*.cdn.example.com"], 90);
		const created = await owner.caller.certificate.create({
			name: "shop",
			certificatePem: pair.chainPem,
			privateKeyPem: pair.privateKeyPem,
		});
		certId = created.id;
	});
	afterAll(async () => {
		await h.close();
	});

	const spec = (over: Record<string, unknown> = {}) =>
		sampleSpec(nodeId, {
			domains: [{ host: "shop.example.com", port: 80, https: true, certificateId: certId }],
			...over,
		});
	// The settings patch schema re-applies defaults, so every update sends the whole policy.
	const setPolicy = async (patch: Record<string, unknown>) =>
		owner.caller.settings.update({ ...(await owner.caller.settings.get()), ...patch });
	const preflight = async (actor: Actor, s: ReturnType<typeof spec>, serviceId?: string) =>
		(await actor.caller.service.preflight({ environmentId: envId, serviceId, spec: s })).violations;

	it("stores the chain and key as bound envelopes and shows parsed metadata", async () => {
		const row = (await h.db.db.select().from(certificate).where(eq(certificate.id, certId)))[0];
		expect(row?.privateKey.startsWith("wenv1.")).toBe(true);
		expect(row?.chain.startsWith("wenv1.")).toBe(true);
		expect(row?.privateKey).not.toContain("PRIVATE KEY");
		expect(h.deps.keyring.decrypt(row?.privateKey ?? "", privateKeyAad(certId))).toBe(
			pair.privateKeyPem.trim(),
		);
		expect(h.deps.keyring.decrypt(row?.chain ?? "", chainAad(certId))).toContain(
			"BEGIN CERTIFICATE",
		);
		// A copied envelope does not decrypt under another row's context.
		expect(() =>
			h.deps.keyring.decrypt(row?.privateKey ?? "", privateKeyAad("crt_other")),
		).toThrow();

		const dto = (await owner.caller.certificate.list({})).items.find((c) => c.id === certId);
		expect(dto).toMatchObject({
			name: "shop",
			commonName: "shop.example.com",
			subjects: ["shop.example.com", "*.cdn.example.com"],
			issuer: "Test CA",
			keyType: "ec",
			keyBits: 256,
			chainLength: 2,
			status: "valid",
			usedBy: [],
		});
		expect(dto?.notAfter).toBeTruthy();
	});

	it("never returns the chain or the private key from create or list", async () => {
		const extra = await issueTestCertificate(["extra.example.com"]);
		const created = await owner.caller.certificate.create({
			name: "extra",
			certificatePem: extra.chainPem,
			privateKeyPem: extra.privateKeyPem,
		});
		const everything = JSON.stringify([created, await owner.caller.certificate.list({})]);
		expect(everything).not.toContain("PRIVATE KEY");
		expect(everything).not.toContain("BEGIN CERTIFICATE");
		expect(Object.keys(created)).not.toContain("privateKey");
		expect(Object.keys(created)).not.toContain("chain");
	});

	it("rejects a key that does not match, a weak key, an expired certificate and a duplicate name", async () => {
		const other = await issueTestCertificate(["other.example.com"]);
		expect(
			await codeOf(() =>
				owner.caller.certificate.create({
					name: "mismatch",
					certificatePem: pair.chainPem,
					privateKeyPem: other.privateKeyPem,
				}),
			),
		).toBe("BAD_REQUEST");
		expect(
			await codeOf(() =>
				owner.caller.certificate.create({
					name: "weak",
					certificatePem: pair.chainPem,
					privateKeyPem: rsaKeyPem(1024),
				}),
			),
		).toBe("BAD_REQUEST");
		const expired = await issueTestCertificate(["old.example.com"], 0);
		expect(
			await codeOf(() =>
				owner.caller.certificate.create({
					name: "expired",
					certificatePem: expired.chainPem,
					privateKeyPem: expired.privateKeyPem,
				}),
			),
		).toBe("BAD_REQUEST");
		expect(
			await codeOf(() =>
				owner.caller.certificate.create({
					name: "shop",
					certificatePem: other.chainPem,
					privateKeyPem: other.privateKeyPem,
				}),
			),
		).toBe("CONFLICT");
		expect(
			await codeOf(() =>
				owner.caller.certificate.create({
					name: "garbage",
					certificatePem: "not pem",
					privateKeyPem: pair.privateKeyPem,
				}),
			),
		).toBe("BAD_REQUEST");
	});

	it("audits a key reveal before decrypting and limits it to certificate:reveal", async () => {
		const revealed = await admin.caller.certificate.revealKey({ id: certId });
		expect(revealed.privateKeyPem).toBe(pair.privateKeyPem.trim());
		const entry = (
			await h.db.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.action, "certificate.reveal_key"), eq(auditLog.resourceId, certId)))
				.orderBy(desc(auditLog.id))
				.limit(1)
		)[0];
		expect(entry?.actorId).toBe(admin.userId);
		expect(JSON.stringify(entry)).not.toContain("PRIVATE KEY");
		expect(await codeOf(() => developer.caller.certificate.revealKey({ id: certId }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => viewer.caller.certificate.revealKey({ id: certId }))).toBe(
			"FORBIDDEN",
		);
		// Developers and viewers can still pick a certificate by reading its metadata.
		expect((await developer.caller.certificate.list({})).items.length).toBeGreaterThan(0);
		expect(
			await codeOf(() =>
				developer.caller.certificate.create({
					name: "x",
					certificatePem: pair.chainPem,
					privateKeyPem: pair.privateKeyPem,
				}),
			),
		).toBe("FORBIDDEN");
	});

	it("does not show, reveal or delete certificates of another organization", async () => {
		expect((await outsider.caller.certificate.list({})).items).toEqual([]);
		expect(await codeOf(() => outsider.caller.certificate.revealKey({ id: certId }))).toBe(
			"NOT_FOUND",
		);
		expect(await codeOf(() => outsider.caller.certificate.delete({ id: certId }))).toBe(
			"NOT_FOUND",
		);
		const project = await outsider.caller.project.create({ name: "Theirs" });
		const theirEnv = await outsider.caller.environment.create({
			projectId: project.id,
			name: "Prod",
		});
		const theirNode = await h.addNode(outsider.orgId);
		const pre = await outsider.caller.service.preflight({
			environmentId: theirEnv.id,
			spec: sampleSpec(theirNode, {
				domains: [{ host: "shop.example.com", port: 80, certificateId: certId }],
			}),
		});
		expect(pre.violations.map((v) => v.code)).toContain("CERTIFICATE_NOT_FOUND");
	});

	it("checks certificate references per field: existence, host coverage, https and expiry", async () => {
		expect(await preflight(owner, spec())).toEqual([]);
		const wrongHost = await preflight(
			owner,
			spec({ domains: [{ host: "blog.example.com", port: 80, certificateId: certId }] }),
		);
		expect(wrongHost).toContainEqual(
			expect.objectContaining({
				code: "CERTIFICATE_HOST_MISMATCH",
				path: "domains.0.certificateId",
			}),
		);
		const wildcard = await preflight(
			owner,
			spec({ domains: [{ host: "img.cdn.example.com", port: 80, certificateId: certId }] }),
		);
		expect(wildcard.map((v) => v.code)).not.toContain("CERTIFICATE_HOST_MISMATCH");
		const missing = await preflight(
			owner,
			spec({ domains: [{ host: "shop.example.com", port: 80, certificateId: "crt_missing" }] }),
		);
		expect(missing).toContainEqual(
			expect.objectContaining({ code: "CERTIFICATE_NOT_FOUND", path: "domains.0.certificateId" }),
		);
		const plain = await preflight(
			owner,
			spec({
				domains: [{ host: "shop.example.com", port: 80, https: false, certificateId: certId }],
			}),
		);
		expect(plain).toContainEqual(
			expect.objectContaining({
				code: "CERTIFICATE_REQUIRES_HTTPS",
				path: "domains.0.certificateId",
			}),
		);

		await h.db.db
			.update(certificate)
			.set({ notAfter: new Date(Date.now() - 1000) })
			.where(eq(certificate.id, certId));
		const expired = await preflight(owner, spec());
		expect(expired).toContainEqual(expect.objectContaining({ code: "CERTIFICATE_EXPIRED" }));
		await h.db.db
			.update(certificate)
			.set({ notAfter: new Date(Date.now() + 80 * 86_400_000) })
			.where(eq(certificate.id, certId));
	});

	it("refuses to delete a certificate a service uses, and deletes it once unused", async () => {
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name: "uses-cert",
			spec: spec(),
		});
		expect(
			(await owner.caller.certificate.list({})).items.find((c) => c.id === certId)?.usedBy,
		).toEqual([{ id: svc.id, name: "uses-cert" }]);
		expect(await codeOf(() => owner.caller.certificate.delete({ id: certId }))).toBe("CONFLICT");
		await owner.caller.service.update({
			id: svc.id,
			spec: spec({ domains: [{ host: "shop.example.com", port: 80 }] }),
		});
		const throwaway = await issueTestCertificate(["gone.example.com"]);
		const gone = await owner.caller.certificate.create({
			name: "gone",
			certificatePem: throwaway.chainPem,
			privateKeyPem: throwaway.privateKeyPem,
		});
		await owner.caller.certificate.delete({ id: gone.id });
		expect((await owner.caller.certificate.list({})).items.map((c) => c.id)).not.toContain(gone.id);
		const deleted = await h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "certificate.delete"), eq(auditLog.resourceId, gone.id)));
		expect(deleted).toHaveLength(1);
		await owner.caller.service.remove({ id: svc.id, purgeVolumes: false }).catch(() => undefined);
	});

	it("gates published ports on the organization policy and reports each field", async () => {
		const withPort = (publish: Record<string, unknown>) =>
			spec({ domains: [], ports: [{ container: 80, publish }] });
		const denied = await preflight(owner, withPort({ hostPort: 9100 }));
		expect(denied).toContainEqual(
			expect.objectContaining({ code: "PUBLISH_DISABLED", path: "ports.0.publish" }),
		);

		await setPolicy({ allowPublishedPorts: true });
		expect(await preflight(owner, withPort({ hostPort: 9100 }))).toEqual([]);
		expect(await preflight(owner, withPort({ hostPort: 4100 }))).toContainEqual(
			expect.objectContaining({ code: "PUBLISH_PORT_RESERVED", path: "ports.0.publish.hostPort" }),
		);
		expect(await preflight(owner, withPort({ hostPort: 8080 }))).toContainEqual(
			expect.objectContaining({ code: "PUBLISH_PORT_RESERVED" }),
		);
		expect(await preflight(owner, withPort({ hostPort: 600 }))).toContainEqual(
			expect.objectContaining({ code: "PUBLISH_PRIVILEGED_PORT" }),
		);
		expect(
			await preflight(owner, withPort({ hostPort: 9100, bindAddress: "0.0.0.0" })),
		).toContainEqual(
			expect.objectContaining({ code: "PUBLISH_BIND_DENIED", path: "ports.0.publish.bindAddress" }),
		);

		await setPolicy({ allowPublishOnAllInterfaces: true, allowPrivilegedHostPorts: true });
		expect(await preflight(owner, withPort({ hostPort: 9100, bindAddress: "0.0.0.0" }))).toEqual(
			[],
		);
		expect(await preflight(owner, withPort({ hostPort: 600 }))).toEqual([]);
		// Platform ports stay blocked even with every flag on.
		expect(await preflight(owner, withPort({ hostPort: 443 }))).toContainEqual(
			expect.objectContaining({ code: "PUBLISH_PORT_RESERVED" }),
		);
		await setPolicy({
			allowPublishedPorts: false,
			allowPublishOnAllInterfaces: false,
			allowPrivilegedHostPorts: false,
		});
	});

	it("checks published ports for uniqueness per node and for the Kubernetes NodePort range", async () => {
		await setPolicy({ allowPublishedPorts: true });
		const publishing = (port: number, bind?: string) =>
			spec({
				domains: [],
				ports: [
					{ container: 80, publish: { hostPort: port, ...(bind ? { bindAddress: bind } : {}) } },
				],
			});
		const first = await owner.caller.service.create({
			environmentId: envId,
			name: "pub-a",
			spec: publishing(9201),
		});
		expect(await preflight(owner, publishing(9201))).toContainEqual(
			expect.objectContaining({ code: "PUBLISH_PORT_IN_USE", path: "ports.0.publish.hostPort" }),
		);
		expect(await preflight(owner, publishing(9201), first.id)).toEqual([]);
		expect(await preflight(owner, publishing(9202))).toEqual([]);

		const otherNode = await h.addNode(orgId, "node-2");
		expect(await preflight(owner, { ...publishing(9201), nodeId: otherNode })).toEqual([]);

		await h.db.db.update(node).set({ runtime: "kubernetes" }).where(eq(node.id, otherNode));
		const k8s = await preflight(owner, { ...publishing(9300), nodeId: otherNode });
		expect(k8s).toContainEqual(expect.objectContaining({ code: "PUBLISH_NODEPORT_RANGE" }));
		expect(k8s).toContainEqual(
			expect.objectContaining({ code: "PUBLISH_NODEPORT_ALL_INTERFACES" }),
		);
		await setPolicy({ allowPublishOnAllInterfaces: true });
		expect(await preflight(owner, { ...publishing(31000, "0.0.0.0"), nodeId: otherNode })).toEqual(
			[],
		);
		await setPolicy({ allowPublishedPorts: false, allowPublishOnAllInterfaces: false });
	});

	it("reports redirect loops, missing hosts and hosts another service already uses", async () => {
		const redirecting = (redirects: unknown[], extra: Record<string, unknown> = {}) =>
			spec({ domains: [{ host: "app.example.org", port: 80 }], redirects, ...extra });
		const loop = await preflight(owner, redirecting([{ toUrl: "https://app.example.org/x" }]));
		expect(loop).toContainEqual(
			expect.objectContaining({ code: "REDIRECT_LOOP", path: "redirects.0.toUrl" }),
		);
		const fine = await preflight(
			owner,
			redirecting([
				{ fromHost: "old.example.org", toUrl: "https://app.example.org/", permanent: true },
			]),
		);
		expect(fine).toEqual([]);

		const taken = await owner.caller.service.create({
			environmentId: envId,
			name: "owns-host",
			spec: spec({ domains: [{ host: "taken.example.org", port: 80 }] }),
		});
		const hijack = await preflight(
			owner,
			redirecting([{ fromHost: "taken.example.org", toUrl: "https://app.example.org/" }]),
		);
		expect(hijack).toContainEqual(
			expect.objectContaining({ code: "REDIRECT_HOST_IN_USE", path: "redirects.0.fromHost" }),
		);
		expect(
			await preflight(
				owner,
				redirecting([{ fromHost: "taken.example.org", toUrl: "https://app.example.org/" }]),
				taken.id,
			),
		).toEqual([]);

		// A service whose redirect claims a host also blocks another service from serving it.
		const claimer = await owner.caller.service.create({
			environmentId: envId,
			name: "claims-host",
			spec: redirecting([{ fromHost: "legacy.example.org", toUrl: "https://app.example.org/" }]),
		});
		const blocked = await preflight(
			owner,
			spec({ domains: [{ host: "legacy.example.org", port: 80 }] }),
		);
		expect(blocked).toContainEqual(
			expect.objectContaining({ code: "DOMAIN_REDIRECTED_BY_OTHER", path: "domains.0.host" }),
		);
		expect(claimer.id).toBeTruthy();

		// www redirect: the counterpart host belongs to this service, so it cannot be served elsewhere either.
		await owner.caller.service.create({
			environmentId: envId,
			name: "www-owner",
			spec: spec({ domains: [{ host: "www.brand.example.org", port: 80 }], wwwRedirect: "to-www" }),
		});
		const rival = await preflight(
			owner,
			spec({ domains: [{ host: "brand.example.org", port: 80 }] }),
		);
		expect(rival).toContainEqual(expect.objectContaining({ code: "DOMAIN_REDIRECTED_BY_OTHER" }));
	});

	it("reports config mount and basic auth problems per field", async () => {
		const forbidden = await preflight(
			owner,
			spec({
				configMounts: [{ mountPath: "/proc/sys", files: [{ name: "a.conf", content: "x" }] }],
			}),
		);
		expect(forbidden).toContainEqual(
			expect.objectContaining({
				code: "CONFIG_MOUNT_FORBIDDEN_PATH",
				path: "configMounts.0.mountPath",
			}),
		);
		const huge = await preflight(
			owner,
			spec({
				configMounts: [
					{
						mountPath: "/etc/big",
						files: [
							{ name: "a", content: "x".repeat(200_000) },
							{ name: "b", content: "y".repeat(100_000) },
						],
					},
				],
			}),
		);
		expect(huge).toContainEqual(expect.objectContaining({ code: "CONFIG_MOUNT_TOO_LARGE" }));
		const overlap = await preflight(
			owner,
			spec({
				volumes: [{ name: "data", mountPath: "/etc/app" }],
				configMounts: [{ mountPath: "/etc/app/conf", files: [{ name: "a", content: "x" }] }],
			}),
		);
		expect(overlap).toContainEqual(expect.objectContaining({ code: "CONFIG_MOUNT_PATH_CONFLICT" }));

		const missing = await preflight(
			owner,
			spec({
				basicAuth: { users: [{ username: "ops", secretName: "NOPE" }] },
				configMounts: [
					{ mountPath: "/etc/s", files: [{ name: "k", secret: true, secretName: "ALSO_NOPE" }] },
				],
			}),
		);
		expect(missing).toContainEqual(
			expect.objectContaining({ code: "SECRET_NOT_FOUND", path: "basicAuth.users.0.secretName" }),
		);
		expect(missing).toContainEqual(
			expect.objectContaining({
				code: "SECRET_NOT_FOUND",
				path: "configMounts.0.files.0.secretName",
			}),
		);
	});

	it("keeps a secret that basic auth or a config file uses from being deleted", async () => {
		const pw = await owner.caller.secret.create({
			environmentId: envId,
			name: "OPS_PASSWORD",
			value: "correct-horse-battery",
		});
		const file = await owner.caller.secret.create({
			environmentId: envId,
			name: "TLS_KEY_FILE",
			value: "file-secret-content",
		});
		const svc = await owner.caller.service.create({
			environmentId: envId,
			name: "guarded",
			spec: spec({
				domains: [{ host: "guarded.example.org", port: 80 }],
				basicAuth: { users: [{ username: "ops", secretName: "OPS_PASSWORD" }] },
				configMounts: [
					{ mountPath: "/etc/s", files: [{ name: "k", secret: true, secretName: "TLS_KEY_FILE" }] },
				],
			}),
		});
		expect(await codeOf(() => owner.caller.secret.delete({ id: pw.id }))).toBe("CONFLICT");
		expect(await codeOf(() => owner.caller.secret.delete({ id: file.id }))).toBe("CONFLICT");
		await owner.caller.service.update({
			id: svc.id,
			spec: spec({ domains: [{ host: "guarded.example.org", port: 80 }] }),
		});
		expect(await codeOf(() => owner.caller.secret.delete({ id: pw.id }))).toBe("OK");
		expect(await codeOf(() => owner.caller.secret.delete({ id: file.id }))).toBe("OK");
	});

	it("announces each expiry window once through the event bus", async () => {
		const soon = await issueTestCertificate(["soon.example.com"], 10);
		const created = await owner.caller.certificate.create({
			name: "soon",
			certificatePem: soon.chainPem,
			privateKeyPem: soon.privateKeyPem,
		});
		const seen: PlatformEvent[] = [];
		const off = onPlatformEvent((e) => {
			if (e.kind === "certificate.expiring" && e.certificateId === created.id) seen.push(e);
		});
		let clock = new Date();
		const monitor = new CertificateMonitor(h.deps.db, { now: () => clock });
		try {
			await monitor.tick();
			await monitor.tick();
			expect(seen).toHaveLength(1);
			expect(seen[0]).toMatchObject({ organizationId: orgId, daysLeft: 9 });
			clock = new Date(clock.getTime() + 3 * 86_400_000);
			await monitor.tick();
			expect(seen).toHaveLength(2);
			clock = new Date(clock.getTime() + 20 * 86_400_000);
			await monitor.tick();
			expect(seen).toHaveLength(3);
			expect(seen[2]).toMatchObject({ daysLeft: -14 });
			await monitor.tick();
			expect(seen).toHaveLength(3);
		} finally {
			off();
		}
	});
});
