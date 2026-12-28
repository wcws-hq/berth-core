import type { Readable } from "node:stream";
import { scopeName } from "@wcws/runtime";
import type { WorkloadRef } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildDeployment,
	buildNamespace,
	buildServiceAccount,
	type K8sRuntime,
} from "../src/index";
import {
	AGNHOST,
	adminApi,
	clusterAvailable,
	createRuntime,
	deleteScope,
	desiredWorkload,
	eventually,
	hooks,
	hostFor,
	ingressGet,
	newScope,
	suiteTitle,
} from "./helpers";

async function readAll(stream: Readable): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of stream) chunks.push(Buffer.from(c));
	return Buffer.concat(chunks).toString("utf8");
}

describe.skipIf(!clusterAvailable)(suiteTitle("pod security and network isolation on kind"), () => {
	const scope = newScope();
	const otherScope = { ...scope, environmentSlug: "bare" };
	const ns = scopeName(scope);
	const otherNs = scopeName(otherScope);
	const api = adminApi();
	let rt: K8sRuntime;

	beforeAll(async () => {
		rt = await createRuntime();
	});
	afterAll(async () => {
		await deleteScope(scope);
		await deleteScope(otherScope);
	});

	/** `agnhost connect` exits 0 when the TCP connection opens and 1 (printing TIMEOUT or REFUSED) otherwise. */
	async function connect(from: WorkloadRef, target: string) {
		const s = await rt.execStream(from, ["/agnhost", "connect", target, "--timeout=4s"]);
		const stdout = await readAll(s.stdout);
		const { exitCode, stderr } = await s.wait();
		return { exitCode, text: `${stdout}${stderr}` };
	}

	it("rejects an image that needs root with a clear, actionable message", async () => {
		// nginx wants to run as root: it must bind :80 and write under /var/cache. The runtime always runs
		// it as the spec's non-root uid, so it crashes, and the failure explains why.
		const d = desiredWorkload(scope, "rootimg", {
			image: "nginx:1.27-alpine",
			spec: { ports: [{ container: 80 }], health: undefined, env: {} },
		});
		const error = await rt.apply(d, hooks().hooks).then(
			() => undefined,
			(e: Error) => e,
		);
		expect(error).toBeInstanceOf(Error);
		expect(error?.message).toContain(d.revisionId);
		expect(error?.message).toMatch(/crash looping|exited with code/);
		expect(error?.message).toMatch(/Permission denied|permission denied/);
		expect(await api.get("Deployment", "rootimg", ns)).toBeUndefined();
	});

	it("surfaces Pod Security Admission rejections in status().message", async () => {
		// Bypass the runtime's own hardening to prove the namespace itself enforces `restricted`
		// and that the rejection reaches the operator.
		const d = desiredWorkload(scope, "psa", {
			image: "nginx:1.27-alpine",
			spec: { ports: [{ container: 80 }], health: undefined },
		});
		await rt.apply(desiredWorkload(scope, "psaseed"), hooks().hooks);
		const dep = buildDeployment(d, {
			name: "psa",
			replicas: 1,
			strategy: "RollingUpdate",
			hasEnvSecret: false,
			hasPullSecret: false,
			progressDeadlineSeconds: 600,
		});
		const pod = dep.spec?.template.spec;
		const container = pod?.containers[0];
		if (!pod || !container) throw new Error("deployment builder returned no pod");
		pod.securityContext = {};
		container.securityContext = { privileged: true };
		await api.apply("ServiceAccount", buildServiceAccount(d, false));
		await api.apply("Deployment", dep);

		const status = await eventually(
			async () => {
				const [s] = await rt.status([d]);
				return s?.phase === "failed" && /PodSecurity/.test(s.message ?? "") ? s : undefined;
			},
			{ what: "PSA rejection in status", timeoutMs: 60_000 },
		);
		expect(status.message).toMatch(/violates PodSecurity "restricted:latest"/);
		expect(status.message).toMatch(/privileged|runAsNonRoot|allowPrivilegeEscalation/);
		expect(status.readyReplicas).toBe(0);
	});

	it("surfaces ImagePullBackOff in status().message", async () => {
		const d = desiredWorkload(scope, "pullfail", {
			image: "traefik/whoami:v0.0.0-does-not-exist",
			spec: { strategy: { type: "rolling", autoRollback: false } },
		});
		await rt.apply(d, hooks().hooks).catch(() => undefined);
		const [status] = await rt.status([d]);
		expect(status?.phase).toBe("failed");
		expect(status?.message).toMatch(/ImagePullBackOff|ErrImagePull/);
	});

	it("enforces NetworkPolicy: other namespaces are blocked, the ingress controller and same-namespace pods are allowed", async () => {
		const target = desiredWorkload(scope, "target", {
			spec: { domains: [{ host: hostFor(scope, "target"), port: 8080, https: false }] },
		});
		const peer = desiredWorkload(scope, "peer", {
			image: AGNHOST,
			spec: { args: ["pause"], ports: [], health: undefined, env: {} },
		});
		await rt.apply(target, hooks().hooks);
		await rt.apply(peer, hooks().hooks);

		// A namespace without any policy, to act as a "foreign" client and server.
		await api.apply("Namespace", buildNamespace(otherScope, otherNs, "restricted"));
		const foreign = desiredWorkload(otherScope, "foreign", {
			image: AGNHOST,
			spec: {
				args: ["netexec", "--http-port=8080"],
				ports: [{ container: 8080 }],
				health: undefined,
				env: {},
			},
		});
		await api.apply("ServiceAccount", buildServiceAccount(foreign, false));
		await api.apply(
			"Deployment",
			buildDeployment(foreign, {
				name: "foreign",
				replicas: 1,
				strategy: "RollingUpdate",
				hasEnvSecret: false,
				hasPullSecret: false,
				progressDeadlineSeconds: 300,
			}),
		);
		await eventually(
			async () =>
				(await api.get("Deployment", "foreign", otherNs))?.status?.availableReplicas === 1,
			{ what: "foreign pod", timeoutMs: 120_000 },
		);

		// 1. The ingress controller can reach the workload.
		const viaIngress = await eventually(
			async () => {
				const r = await ingressGet(hostFor(scope, "target"));
				return r.status === 200 ? r : undefined;
			},
			{ what: "ingress to target" },
		);
		expect(viaIngress.body).toContain("Name: target");

		// 2. Same namespace is allowed.
		const sameNs = await connect(peer, `target.${ns}.svc:8080`);
		expect(sameNs).toMatchObject({ exitCode: 0 });

		// 3. Another namespace cannot reach in (ingress policy of the target namespace).
		const blockedIn = await connect(foreign, `target.${ns}.svc:8080`);
		expect(blockedIn.exitCode).not.toBe(0);
		expect(blockedIn.text).toContain("TIMEOUT");

		// 4. Workloads cannot reach other namespaces' pods (egress policy), not even by pod IP.
		const foreignPod = (await api.list("Pod", { namespace: otherNs })).find((p) => p.status?.podIP);
		const foreignIp = foreignPod?.status?.podIP;
		expect(foreignIp).toBeDefined();
		const blockedOut = await connect(peer, `${foreignIp}:8080`);
		expect(blockedOut.exitCode).not.toBe(0);
		expect(blockedOut.text).toContain("TIMEOUT");

		// 5. DNS and the public internet are allowed.
		const internet = await connect(peer, "example.com:443");
		expect(internet).toMatchObject({ exitCode: 0 });

		// 6. The block in (3) was the policy, not broken routing: an explicit allow lifts it.
		await api.apply("NetworkPolicy", {
			apiVersion: "networking.k8s.io/v1",
			kind: "NetworkPolicy",
			metadata: { name: "test-allow-foreign", namespace: ns },
			spec: {
				podSelector: {},
				policyTypes: ["Ingress"],
				ingress: [
					{
						_from: [
							{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": otherNs } } },
						],
					},
				],
			},
		});
		await eventually(async () => (await connect(foreign, `target.${ns}.svc:8080`)).exitCode === 0, {
			what: "allow rule to take effect",
			timeoutMs: 40_000,
			intervalMs: 500,
		});
	});

	it("does not leak the pod's own API credentials", async () => {
		const peer = desiredWorkload(scope, "peer", {
			image: AGNHOST,
			spec: { args: ["pause"], ports: [], health: undefined, env: {} },
		});
		const s = await rt.execStream(peer, [
			"sh",
			"-c",
			"ls /var/run/secrets/kubernetes.io/serviceaccount 2>&1; echo rc=$?",
		]);
		expect(await readAll(s.stdout)).toMatch(/No such file or directory/);
		const target = await api.get("Deployment", "target", ns);
		expect(target?.spec?.template.spec?.automountServiceAccountToken).toBe(false);
	});
});
