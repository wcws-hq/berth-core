import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpMethod, KubeConfig } from "@kubernetes/client-node";
import { LABELS, scopeName } from "@wcws/runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { K8sApiError, KubeApi } from "../src/api";
import type { K8sRuntime } from "../src/index";
import {
	adminApi,
	adminKubeConfig,
	BUSYBOX,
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
	whoamiName,
} from "./helpers";

const RBAC_FILE = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../../../deploy/k8s/agent-rbac.yaml",
);
const APPLY = "application/apply-patch+yaml";
const PATHS: Record<string, (name: string) => string> = {
	Namespace: (n) => `/api/v1/namespaces/${n}`,
	ServiceAccount: (n) => `/api/v1/namespaces/wcws-system/serviceaccounts/${n}`,
	ClusterRole: (n) => `/apis/rbac.authorization.k8s.io/v1/clusterroles/${n}`,
	ClusterRoleBinding: (n) => `/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${n}`,
};

describe.skipIf(!clusterAvailable)(
	suiteTitle("runtime with only the agent ServiceAccount permissions"),
	() => {
		const scope = newScope();
		const ns = scopeName(scope);
		const admin = adminApi();
		let dir: string;
		let rt: K8sRuntime;
		let agentApi: KubeApi;

		beforeAll(async () => {
			for (const doc of parseAllDocuments(readFileSync(RBAC_FILE, "utf8"))) {
				const obj = doc.toJS() as { kind: string; metadata: { name: string } };
				const path = PATHS[obj.kind]?.(obj.metadata.name);
				if (!path) throw new Error(`agent-rbac.yaml contains unexpected kind ${obj.kind}`);
				await admin.request({
					method: HttpMethod.PATCH,
					path,
					query: { fieldManager: "wcws-test", force: "true" },
					body: obj,
					contentType: APPLY,
				});
			}
			const token = (await admin.request({
				method: HttpMethod.POST,
				path: "/api/v1/namespaces/wcws-system/serviceaccounts/wcws-agent/token",
				body: {
					apiVersion: "authentication.k8s.io/v1",
					kind: "TokenRequest",
					spec: { expirationSeconds: 3600 },
				},
			})) as { status: { token: string } };

			const adminKc = adminKubeConfig();
			const cluster = adminKc.getCurrentCluster();
			if (!cluster) throw new Error("admin kubeconfig has no cluster");
			const kc = new KubeConfig();
			kc.loadFromClusterAndUser(
				{ ...cluster, name: "kind-wcws-dev" },
				{ name: "wcws-agent", token: token.status.token },
			);
			kc.setCurrentContext(kc.getContexts()[0]?.name ?? "");
			dir = mkdtempSync(join(tmpdir(), "wcws-agent-kc-"));
			const file = join(dir, "kubeconfig");
			writeFileSync(file, kc.exportConfig(), { mode: 0o600 });
			chmodSync(file, 0o600);
			rt = await createRuntime({ kubeconfigPath: file });
			agentApi = new KubeApi(kc);
		});

		afterAll(async () => {
			await deleteScope(scope);
			if (dir) rmSync(dir, { recursive: true, force: true });
			await admin.delete("Namespace", "wcws-system");
			await admin
				.request({
					method: HttpMethod.DELETE,
					path: PATHS.ClusterRoleBinding?.("wcws-agent") ?? "",
				})
				.catch(() => undefined);
			await admin
				.request({ method: HttpMethod.DELETE, path: PATHS.ClusterRole?.("wcws-agent") ?? "" })
				.catch(() => undefined);
		});

		it("authenticates as the ServiceAccount, not as an admin", async () => {
			const forbidden = await agentApi
				.request({
					method: HttpMethod.GET,
					path: "/apis/rbac.authorization.k8s.io/v1/clusterroles",
				})
				.catch((e: unknown) => e);
			expect(forbidden).toBeInstanceOf(K8sApiError);
			expect((forbidden as K8sApiError).status).toBe(403);
		});

		it("cannot do the things the agent must never do", async () => {
			const attempts: [string, () => Promise<unknown>][] = [
				["delete a namespace", () => agentApi.delete("Namespace", "default")],
				[
					"create cluster role bindings",
					() =>
						agentApi.request({
							method: HttpMethod.POST,
							path: "/apis/rbac.authorization.k8s.io/v1/clusterrolebindings",
							body: {
								apiVersion: "rbac.authorization.k8s.io/v1",
								kind: "ClusterRoleBinding",
								metadata: { name: "evil" },
								roleRef: {
									apiGroup: "rbac.authorization.k8s.io",
									kind: "ClusterRole",
									name: "cluster-admin",
								},
								subjects: [
									{ kind: "ServiceAccount", name: "wcws-agent", namespace: "wcws-system" },
								],
							},
						}),
				],
				[
					"use nodes/proxy",
					() =>
						agentApi.request({
							method: HttpMethod.GET,
							path: "/api/v1/nodes/wcws-dev-control-plane/proxy/stats/summary",
						}),
				],
				["delete network policies", () => agentApi.delete("NetworkPolicy", "anything", "default")],
				[
					"create pods directly",
					() =>
						agentApi.apply("Pod", {
							apiVersion: "v1",
							kind: "Pod",
							metadata: { name: "x", namespace: "default" },
							spec: { containers: [] },
						}),
				],
			];
			for (const [what, attempt] of attempts) {
				const error = await attempt().then(
					() => undefined,
					(e: unknown) => e,
				);
				expect(error, `should not be allowed to ${what}`).toBeInstanceOf(K8sApiError);
				expect((error as K8sApiError).status, what).toBe(403);
			}
		});

		it("runs the whole runtime lifecycle with only those permissions", async () => {
			await rt.prepare({ httpPort: 80, httpsPort: 443 });
			const info = await rt.info();
			expect(info.cpus).toBeGreaterThan(0);

			const host = hostFor(scope, "rbac");
			const spec = (type: string, name: string, extra: Record<string, unknown> = {}) => ({
				domains: [{ host, port: 8080, https: true }],
				strategy: { type, canaryPercent: 50, healthGateSec: 6, autoRollback: true },
				env: { WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: name },
				...extra,
			});
			const secrets = { SOME_SECRET: "value" };

			// rolling (+ secret, https domain with redirect middleware)
			const v1 = desiredWorkload(scope, "rbac", { secrets, spec: spec("rolling", "r1") });
			expect((await rt.apply(v1, hooks().hooks)).phase).toBe("running");
			await eventually(
				async () => (await ingressGet(host, "/", { tls: true })).body.includes("Name: r1"),
				{ what: "https route" },
			);

			// bluegreen, canary, recreate each exercise different verbs (delete deployments, TraefikService, IngressRoute, ...)
			await rt.apply(
				desiredWorkload(scope, "rbac", { secrets, spec: spec("bluegreen", "g2") }),
				hooks().hooks,
			);
			const canary = await rt.apply(
				desiredWorkload(scope, "rbac", { secrets, spec: spec("canary", "c3") }),
				hooks().hooks,
			);
			expect(canary.phase).toBe("running");
			await rt.apply(
				desiredWorkload(scope, "rbac", { secrets, spec: spec("recreate", "z4") }),
				hooks().hooks,
			);
			await eventually(
				async () => (await ingressGet(host, "/", { tls: true })).body.includes("Name: z4"),
				{ what: "final revision" },
			);

			// rollback needs replicasets (read) and deployments (patch)
			const bad = desiredWorkload(scope, "rbac", {
				image: "traefik/whoami:v0.0.0-does-not-exist",
				secrets,
				spec: spec("rolling", "bad"),
			});
			await expect(rt.apply(bad, hooks().hooks)).rejects.toThrow(/Rolled back to revision/);

			// status, logs, exec, execStream, metrics
			const ref = { ...bad, name: "rbac" };
			expect((await rt.status([ref]))[0]?.phase).toBe("running");
			let logs = "";
			for await (const c of rt.logs(ref, {
				tail: 5,
				follow: false,
				signal: new AbortController().signal,
			}))
				logs += c.text;
			expect(logs.length).toBeGreaterThan(0);

			const sidecar = desiredWorkload(scope, "rbacsh", {
				image: BUSYBOX,
				spec: { command: ["sleep", "3600"], ports: [], health: undefined, env: {} },
			});
			await rt.apply(sidecar, hooks().hooks);
			const s = await rt.execStream(sidecar, ["echo", "via-agent-sa"]);
			const out: Buffer[] = [];
			for await (const c of s.stdout) out.push(Buffer.from(c));
			expect(Buffer.concat(out).toString().trim()).toBe("via-agent-sa");
			const session = await rt.exec(sidecar, ["sh"], { cols: 80, rows: 24 });
			let tty = "";
			const reader = (async () => {
				for await (const c of session.output) tty += c.text;
			})();
			session.write("echo tty-works\nexit\n");
			await reader;
			expect(tty).toContain("tty-works");
			await eventually(
				async () => (await rt.metrics()).some((m) => m.workloadId === sidecar.workloadId),
				{
					what: "metrics via metrics.k8s.io",
					timeoutMs: 150_000,
					intervalMs: 5000,
				},
			);

			// stop, restart, remove (+ purge)
			await rt.stop(ref);
			await rt.restart(ref);
			expect((await rt.status([ref]))[0]?.phase).toBe("running");
			await rt.remove(ref, { purgeVolumes: true });
			await rt.remove(sidecar, { purgeVolumes: true });
			expect(
				await admin.list("Deployment", {
					namespace: ns,
					labelSelector: `${LABELS.workloadId}=${ref.workloadId}`,
				}),
			).toHaveLength(0);
			expect(await whoamiName(host)).toBeUndefined();
		});
	},
);
