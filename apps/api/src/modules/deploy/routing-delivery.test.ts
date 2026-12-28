import { certificate, service } from "@wcws/db";
import type { Op } from "@wcws/shared";
import bcrypt from "bcryptjs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { issueTestCertificate, type TestCertificate } from "../certificate/testing";
import {
	closeWorld,
	createWorld,
	logLines,
	runningStatus,
	type World,
	waitForDeployment,
} from "./testing";

type ApplyOp = Extract<Op, { kind: "workload.apply" }>;

const PASSWORD = "correct-horse-battery-staple";
const FILE_SECRET = "api_token = 'test_test_test_test'";

describe("deploy: routing, certificates, basic auth, config files and published ports", () => {
	let w: World;
	let pair: TestCertificate;
	let certId: string;
	let counter = 0;
	const name = (base: string) => `${base}-${++counter}`;
	const applies = (): ApplyOp[] =>
		w.hub.callsOf("workload.apply").flatMap((c) => (c.op.kind === "workload.apply" ? [c.op] : []));

	const setPolicy = async (patch: Record<string, unknown>) =>
		w.owner.caller.settings.update({ ...(await w.owner.caller.settings.get()), ...patch });

	/** Hosts and host ports are unique per spec, because the platform refuses a second service on the same ones. */
	const fullSpec = (over: Record<string, unknown> = {}) => {
		const n = ++specs;
		return baseSpec(n, over);
	};
	let specs = 0;
	const baseSpec = (n: number, over: Record<string, unknown>) => ({
		source: { type: "image" as const, image: "nginx:1.27.2" },
		nodeId: w.nodeId,
		replicas: 1,
		ports: [
			{ container: 80, protocol: "tcp" as const },
			{ container: 5432, protocol: "tcp" as const, publish: { hostPort: 9300 + n } },
		],
		domains: [{ host: `s${n}.shop.example.com`, port: 80, https: true, certificateId: certId }],
		redirects: [
			{
				fromHost: `old${n}.example.com`,
				toUrl: `https://s${n}.shop.example.com/`,
				permanent: true,
			},
		],
		wwwRedirect: "none" as const,
		basicAuth: { users: [{ username: "ops", secretName: "OPS_PASSWORD" }] },
		configMounts: [
			{
				mountPath: "/etc/shop",
				files: [
					{ name: "app.conf", content: "listen = 8080\n" },
					{ name: "token.conf", secret: true as const, secretName: "TOKEN_FILE" },
				],
			},
		],
		...over,
	});

	const createSvc = (svcName: string, over: Record<string, unknown> = {}) =>
		w.owner.caller.service.create({ environmentId: w.envId, name: svcName, spec: fullSpec(over) });

	beforeAll(async () => {
		w = await createWorld();
		pair = await issueTestCertificate(["*.shop.example.com"], 90);
		certId = (
			await w.owner.caller.certificate.create({
				name: "shop",
				certificatePem: pair.chainPem,
				privateKeyPem: pair.privateKeyPem,
			})
		).id;
		await w.owner.caller.secret.create({
			environmentId: w.envId,
			name: "OPS_PASSWORD",
			value: PASSWORD,
		});
		await w.owner.caller.secret.create({
			environmentId: w.envId,
			name: "TOKEN_FILE",
			value: FILE_SECRET,
		});
	});
	afterAll(async () => {
		await closeWorld(w);
	});
	beforeEach(async () => {
		w.hub.calls.length = 0;
		w.hub.setOnline(w.nodeId);
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
		await setPolicy({
			allowPublishedPorts: true,
			allowPublishOnAllInterfaces: false,
			allowPrivilegedHostPorts: false,
		});
	});

	it("delivers hashes, certificates, resolved config files and the publish policy, never the password", async () => {
		const svc = await createSvc(name("full"));
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("succeeded");

		const workload = applies().at(-1)?.workload;
		expect(workload?.certificates).toHaveLength(1);
		const delivered = workload?.certificates[0];
		expect(delivered?.id).toBe(certId);
		expect(delivered?.privateKeyPem).toBe(pair.privateKeyPem.trim());
		expect(delivered?.certificatePem.startsWith(pair.leafPem.trim())).toBe(true);
		expect(delivered?.certificatePem).toContain(pair.caPem.trim());
		const user = workload?.basicAuth?.users[0];
		expect(user?.username).toBe("ops");
		expect(user?.hash).toMatch(/^\$2[aby]\$10\$/);
		expect(await bcrypt.compare(PASSWORD, user?.hash ?? "")).toBe(true);
		expect(workload?.spec.configMounts).toEqual([
			{
				mountPath: "/etc/shop",
				files: [
					{ name: "app.conf", content: "listen = 8080\n", secret: false },
					{ name: "token.conf", content: FILE_SECRET, secret: true },
				],
			},
		]);
		expect(workload?.publishPolicy).toEqual({
			allowPublishedPorts: true,
			allowAllInterfaces: false,
			allowPrivilegedPorts: false,
		});
		expect(workload?.spec.ports[1]?.publish?.hostPort).toBeGreaterThan(9300);
		expect(workload?.spec.redirects[0]?.fromHost).toMatch(/^old\d+\.example\.com$/);
		expect(workload?.spec.domains[0]?.certificateId).toBe(certId);
		expect(Object.keys(workload?.spec ?? {})).not.toContain("basicAuth");

		// The cleartext password and the key never travel in a field of their own.
		const asJson = JSON.stringify(workload);
		expect(asJson).not.toContain(PASSWORD);

		const logs = (await logLines(w, deploymentId)).join("\n");
		expect(logs).not.toContain(PASSWORD);
		expect(logs).not.toContain("test_test_test_test");
		expect(logs).not.toContain(pair.privateKeyPem.split("\n")[1] ?? "unreachable");
	});

	it("refuses a short basic auth password before any node is called", async () => {
		await w.owner.caller.secret.create({
			environmentId: w.envId,
			name: "SHORT_PASSWORD",
			value: "abc",
		});
		const svc = await createSvc(name("short"), {
			basicAuth: { users: [{ username: "ops", secretName: "SHORT_PASSWORD" }] },
			ports: [{ container: 80 }],
		});
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("at least 8 characters");
		expect(applies()).toHaveLength(0);
	});

	it("refuses to deploy with an expired certificate", async () => {
		const svc = await createSvc(name("expired"), { ports: [{ container: 80 }] });
		await w.h.db.db
			.update(certificate)
			.set({ notAfter: new Date(Date.now() - 1000) })
			.where(eq(certificate.id, certId));
		try {
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("failed");
			expect(done.error).toContain("expired");
			expect(applies()).toHaveLength(0);
		} finally {
			await w.h.db.db
				.update(certificate)
				.set({ notAfter: new Date(Date.now() + 80 * 86_400_000) })
				.where(eq(certificate.id, certId));
		}
	});

	it("re-checks the published port policy at deploy time", async () => {
		const svc = await createSvc(name("policy"), { basicAuth: undefined, configMounts: [] });
		await setPolicy({ allowPublishedPorts: false });
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("ports.1.publish");
		expect(applies()).toHaveLength(0);
	});

	it("re-checks per-node port uniqueness at deploy time", async () => {
		const first = await createSvc(name("holder"), {
			basicAuth: undefined,
			configMounts: [],
			ports: [{ container: 80 }, { container: 5432, publish: { hostPort: 9702 } }],
		});
		const second = await createSvc(name("late"), {
			basicAuth: undefined,
			configMounts: [],
			ports: [{ container: 80 }, { container: 5432, publish: { hostPort: 9703 } }],
		});
		// Another writer (an older client, a restore) moves the second service onto the first one's port.
		await w.h.db.db
			.update(service)
			.set({ spec: sql`jsonb_set(${service.spec}, '{ports,1,publish,hostPort}', '9702')` })
			.where(eq(service.id, second.id));
		expect(first.id).toBeTruthy();
		const { deploymentId } = await w.owner.caller.service.deploy({ id: second.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("already published");
		expect(applies()).toHaveLength(0);
	});

	it("deploys a revision stored before these fields existed", async () => {
		const svc = await w.owner.caller.service.create({
			environmentId: w.envId,
			name: name("legacy"),
			spec: {
				source: { type: "image", image: "nginx:1.27.2" },
				nodeId: w.nodeId,
				ports: [{ container: 80 }],
			},
		});
		// The service row is rewritten to the shape an older API stored; deploying snapshots it as it is.
		for (const key of ["redirects", "wwwRedirect", "configMounts"]) {
			await w.h.db.db
				.update(service)
				.set({ spec: sql`${service.spec} - ${key}::text` })
				.where(eq(service.id, svc.id));
		}
		const stored = (await w.h.db.db.select().from(service).where(eq(service.id, svc.id)))[0];
		expect(Object.keys(stored?.spec ?? {})).not.toContain("redirects");
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("succeeded");
		const workload = applies().at(-1)?.workload;
		expect(workload?.spec.redirects).toEqual([]);
		expect(workload?.spec.configMounts).toEqual([]);
		expect(workload?.basicAuth).toBeUndefined();
		expect(workload?.certificates).toEqual([]);
	});
});
