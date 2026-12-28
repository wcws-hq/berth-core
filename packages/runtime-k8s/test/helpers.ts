import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { KubeConfig } from "@kubernetes/client-node";
import { scopeName } from "@wcws/runtime";
import { type DesiredWorkload, DesiredWorkloadSchema, newId } from "@wcws/shared";
import { KubeApi } from "../src/api";
import { K8sRuntime, type K8sRuntimeOptions } from "../src/index";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const KUBECONFIG = resolve(root, "data/kind/kubeconfig");
export const PORTS_ENV = resolve(root, "data/kind/ports.env");

export const clusterAvailable = existsSync(KUBECONFIG);
const SKIP_REASON = `kind cluster not found (${KUBECONFIG} missing); run scripts/kind-up.sh`;

/** Suite title that states why it is skipped when the dev cluster is absent. */
export function suiteTitle(name: string): string {
	return clusterAvailable ? name : `${name} [skipped: ${SKIP_REASON}]`;
}

export const WHOAMI = "traefik/whoami:v1.10.4";
export const BUSYBOX = "busybox:1.37.0";
export const AGNHOST = "registry.k8s.io/e2e-test-images/agnhost:2.53";

export function ingressPorts(): { http: number; https: number } {
	const env = readFileSync(PORTS_ENV, "utf8");
	const get = (key: string, fallback: number) => {
		const m = new RegExp(`^${key}=(\\d+)$`, "m").exec(env);
		return m?.[1] ? Number(m[1]) : fallback;
	};
	return { http: get("WCWS_KIND_HTTP_PORT", 8090), https: get("WCWS_KIND_HTTPS_PORT", 8453) };
}

export function adminApi(): KubeApi {
	const kc = new KubeConfig();
	kc.loadFromFile(KUBECONFIG);
	return new KubeApi(kc);
}

export function adminKubeConfig(): KubeConfig {
	const kc = new KubeConfig();
	kc.loadFromFile(KUBECONFIG);
	return kc;
}

export function createRuntime(overrides: Partial<K8sRuntimeOptions> = {}) {
	return K8sRuntime.create({
		kubeconfigPath: KUBECONFIG,
		rolloutTimeoutSec: 150,
		pollMs: 700,
		...overrides,
	});
}

/** Unique environment per test file so concurrent or repeated runs never share a namespace. */
export type Scope = { orgSlug: string; projectSlug: string; environmentSlug: string };

/** Hostnames must be unique per run: other runs may share the same Traefik. */
export function hostFor(scope: Scope, name: string): string {
	return `${name}-${scope.projectSlug}.k8s.localhost`;
}

export function newScope(): Scope {
	const suffix = newId("t").slice(2, 10);
	return { orgSlug: "wcwstest", projectSlug: `p${suffix}`, environmentSlug: "e2e" };
}

export function desiredWorkload(
	scope: Scope,
	name: string,
	patch: {
		image?: string;
		revisionId?: string;
		spec?: Record<string, unknown>;
		secrets?: Record<string, string>;
		podSecurityEnforce?: "restricted" | "baseline";
	} = {},
): DesiredWorkload {
	return DesiredWorkloadSchema.parse({
		workloadId: `svc_${name.replace(/-/g, "")}${scope.projectSlug}`,
		revisionId: patch.revisionId ?? `rev_${newId("r").slice(2, 12)}`,
		...scope,
		name,
		image: patch.image ?? WHOAMI,
		spec: {
			replicas: 1,
			env: { WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: name },
			ports: [{ container: 8080 }],
			resources: { cpuMillis: 100, memoryMiB: 64 },
			health: {
				type: "http",
				path: "/health",
				port: 8080,
				intervalSec: 2,
				timeoutSec: 2,
				retries: 3,
				startPeriodSec: 4,
			},
			strategy: { type: "rolling", canaryPercent: 50, healthGateSec: 6, autoRollback: true },
			...patch.spec,
		},
		secrets: patch.secrets ?? {},
		podSecurityEnforce: patch.podSecurityEnforce ?? "restricted",
	});
}

export function hooks(log: string[] = []) {
	const controller = new AbortController();
	return {
		controller,
		log,
		hooks: { onProgress: (m: string) => void log.push(m), signal: controller.signal },
	};
}

export async function eventually<T>(
	fn: () => Promise<T | undefined | false>,
	opts: { timeoutMs?: number; intervalMs?: number; what: string },
): Promise<T> {
	const end = Date.now() + (opts.timeoutMs ?? 60_000);
	let last: unknown;
	while (Date.now() < end) {
		try {
			const v = await fn();
			if (v) return v;
		} catch (e) {
			last = e;
		}
		await sleep(opts.intervalMs ?? 1000);
	}
	throw new Error(`timed out waiting for ${opts.what}${last ? `: ${String(last)}` : ""}`);
}

export type HttpResult = { status: number; body: string; headers: http.IncomingHttpHeaders };

/** Plain request to the kind ingress NodePort mapped on localhost, with an explicit Host header. */
export function ingressGet(
	host: string,
	path = "/",
	opts: { tls?: boolean } = {},
): Promise<HttpResult> {
	const ports = ingressPorts();
	const { promise, resolve: done, reject } = Promise.withResolvers<HttpResult>();
	const common = {
		host: "127.0.0.1",
		path,
		method: "GET",
		headers: { Host: host },
		timeout: 5000,
	};
	const onResponse = (res: http.IncomingMessage) => {
		const chunks: Buffer[] = [];
		res.on("data", (c: Buffer) => chunks.push(c));
		res.on("end", () =>
			done({
				status: res.statusCode ?? 0,
				body: Buffer.concat(chunks).toString("utf8"),
				headers: res.headers,
			}),
		);
	};
	const req = opts.tls
		? https.request(
				{ ...common, port: ports.https, servername: host, rejectUnauthorized: false },
				onResponse,
			)
		: http.request({ ...common, port: ports.http }, onResponse);
	req.on("timeout", () => req.destroy(new Error("request timed out")));
	req.on("error", reject);
	req.end();
	return promise;
}

export async function deleteScope(scope: Scope): Promise<void> {
	const api = adminApi();
	const name = scopeName(scope);
	await api.delete("Namespace", name);
	const end = Date.now() + 120_000;
	while (Date.now() < end) {
		if (!(await api.get("Namespace", name))) return;
		await sleep(1000);
	}
}

export async function drain(iter: AsyncIterable<{ text: string }>, limit = 1000): Promise<string> {
	let out = "";
	let n = 0;
	for await (const c of iter) {
		out += c.text;
		if (++n >= limit) break;
	}
	return out;
}

export type SampleResult<T> = {
	result: T;
	/** Count of responses per `Name:` value returned by whoami. */
	names: Map<string, number>;
	/** Requests that did not return 200. */
	failures: string[];
};

/** Hits the ingress every 150 ms while `op` runs, to observe traffic during a rollout. */
export async function sampleDuring<T>(
	host: string,
	op: () => Promise<T>,
): Promise<SampleResult<T>> {
	const names = new Map<string, number>();
	const failures: string[] = [];
	let running = true;
	const loop = (async () => {
		while (running) {
			try {
				const r = await ingressGet(host);
				const name = /^Name: (\S+)/m.exec(r.body)?.[1];
				if (r.status === 200 && name) names.set(name, (names.get(name) ?? 0) + 1);
				else failures.push(`status ${r.status}`);
			} catch (e) {
				failures.push(String(e));
			}
			await sleep(150);
		}
	})();
	try {
		const result = await op();
		return { result, names, failures };
	} finally {
		running = false;
		await loop;
	}
}

export async function whoamiName(host: string): Promise<string | undefined> {
	const r = await ingressGet(host);
	return /^Name: (\S+)/m.exec(r.body)?.[1];
}
