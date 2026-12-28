import { setTimeout as sleep } from "node:timers/promises";
import {
	HttpMethod,
	type KubeConfig,
	RequestContext,
	type V1ConfigMap,
	type V1Deployment,
	type V1Ingress,
	type V1IngressClass,
	type V1LimitRange,
	type V1Namespace,
	type V1NetworkPolicy,
	type V1Node,
	type V1ObjectMeta,
	type V1PersistentVolumeClaim,
	type V1Pod,
	type V1ReplicaSet,
	type V1ResourceQuota,
	type V1Secret,
	type V1Service,
	type V1ServiceAccount,
} from "@kubernetes/client-node";
import { getLogger } from "@wcws/logger";

const log = getLogger("runtime-k8s");

const FIELD_MANAGER = "wcws-agent";

/** Traefik CRDs are not part of client-node's models, so they get a small structural type. */
export type TraefikObject = {
	apiVersion: "traefik.io/v1alpha1";
	kind: "IngressRoute" | "TraefikService" | "Middleware";
	metadata: V1ObjectMeta;
	spec: Record<string, unknown>;
};

export type PodMetrics = {
	metadata: { name: string; namespace: string; labels?: Record<string, string> };
	containers: { name: string; usage: { cpu: string; memory: string } }[];
};

type KindTypes = {
	Namespace: V1Namespace;
	ServiceAccount: V1ServiceAccount;
	Secret: V1Secret;
	ConfigMap: V1ConfigMap;
	Service: V1Service;
	PersistentVolumeClaim: V1PersistentVolumeClaim;
	Pod: V1Pod;
	ResourceQuota: V1ResourceQuota;
	LimitRange: V1LimitRange;
	Node: V1Node;
	Deployment: V1Deployment;
	ReplicaSet: V1ReplicaSet;
	NetworkPolicy: V1NetworkPolicy;
	Ingress: V1Ingress;
	IngressClass: V1IngressClass;
	IngressRoute: TraefikObject;
	TraefikService: TraefikObject;
	Middleware: TraefikObject;
};
export type Kind = keyof KindTypes;

type KindInfo = { apiVersion: string; plural: string; namespaced: boolean };

const KINDS: Record<Kind, KindInfo> = {
	Namespace: { apiVersion: "v1", plural: "namespaces", namespaced: false },
	ServiceAccount: { apiVersion: "v1", plural: "serviceaccounts", namespaced: true },
	Secret: { apiVersion: "v1", plural: "secrets", namespaced: true },
	ConfigMap: { apiVersion: "v1", plural: "configmaps", namespaced: true },
	Service: { apiVersion: "v1", plural: "services", namespaced: true },
	PersistentVolumeClaim: { apiVersion: "v1", plural: "persistentvolumeclaims", namespaced: true },
	Pod: { apiVersion: "v1", plural: "pods", namespaced: true },
	ResourceQuota: { apiVersion: "v1", plural: "resourcequotas", namespaced: true },
	LimitRange: { apiVersion: "v1", plural: "limitranges", namespaced: true },
	Node: { apiVersion: "v1", plural: "nodes", namespaced: false },
	Deployment: { apiVersion: "apps/v1", plural: "deployments", namespaced: true },
	ReplicaSet: { apiVersion: "apps/v1", plural: "replicasets", namespaced: true },
	NetworkPolicy: {
		apiVersion: "networking.k8s.io/v1",
		plural: "networkpolicies",
		namespaced: true,
	},
	Ingress: { apiVersion: "networking.k8s.io/v1", plural: "ingresses", namespaced: true },
	IngressClass: { apiVersion: "networking.k8s.io/v1", plural: "ingressclasses", namespaced: false },
	IngressRoute: { apiVersion: "traefik.io/v1alpha1", plural: "ingressroutes", namespaced: true },
	TraefikService: {
		apiVersion: "traefik.io/v1alpha1",
		plural: "traefikservices",
		namespaced: true,
	},
	Middleware: { apiVersion: "traefik.io/v1alpha1", plural: "middlewares", namespaced: true },
};

export class K8sApiError extends Error {
	readonly status: number;
	readonly reason: string;

	constructor(status: number, reason: string, message: string) {
		super(message);
		this.name = "K8sApiError";
		this.status = status;
		this.reason = reason;
	}
}

export function isNotFound(e: unknown): boolean {
	return e instanceof K8sApiError && e.status === 404;
}

type RequestOptions = {
	method: HttpMethod;
	path: string;
	query?: Record<string, string | number | undefined>;
	body?: unknown;
	contentType?: string;
	timeoutMs?: number;
};

const RETRYABLE = new Set([429, 502, 503, 504]);
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Thin typed Kubernetes client over fetch. Generic server-side apply, merge patch, list with
 * pagination, delete. client-node's KubernetesObjectApi cannot deserialize CRD responses (Traefik),
 * so one small client serves every kind the runtime touches.
 */
export class KubeApi {
	constructor(private readonly kc: KubeConfig) {}

	get server(): string {
		const cluster = this.kc.getCurrentCluster();
		if (!cluster) throw new Error("kubeconfig has no active cluster");
		return cluster.server.replace(/\/$/, "");
	}

	private path(kind: Kind, namespace: string | undefined, name?: string): string {
		const info = KINDS[kind];
		const root = info.apiVersion === "v1" ? "/api/v1" : `/apis/${info.apiVersion}`;
		const ns = info.namespaced ? `/namespaces/${requireNs(kind, namespace)}` : "";
		return `${root}${ns}/${info.plural}${name ? `/${encodeURIComponent(name)}` : ""}`;
	}

	async request(opts: RequestOptions): Promise<unknown> {
		const url = new URL(this.server + opts.path);
		for (const [k, v] of Object.entries(opts.query ?? {})) {
			if (v !== undefined) url.searchParams.set(k, String(v));
		}
		const idempotent = opts.method !== HttpMethod.POST;
		let lastError: unknown;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				return await this.once(url, opts);
			} catch (e) {
				lastError = e;
				const retry =
					idempotent &&
					(e instanceof K8sApiError ? RETRYABLE.has(e.status) : isTransientNetworkError(e));
				if (!retry || attempt === 2) throw e;
				const delay = 250 * 2 ** attempt + Math.floor(Math.random() * 100);
				log.warn({ path: opts.path, attempt: attempt + 1 }, "kubernetes request failed, retrying");
				await sleep(delay);
			}
		}
		throw lastError;
	}

	private async once(url: URL, opts: RequestOptions): Promise<unknown> {
		const ctx = new RequestContext(url.toString(), opts.method);
		await this.kc.applySecurityAuthentication(ctx);
		const res = await fetch(url, {
			method: opts.method,
			headers: {
				...ctx.getHeaders(),
				Accept: "application/json",
				...(opts.body === undefined
					? {}
					: { "Content-Type": opts.contentType ?? "application/json" }),
			},
			body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
			signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
			dispatcher: ctx.getDispatcher(),
		} as RequestInit);
		const text = await res.text();
		if (res.ok) return text.length === 0 ? {} : (JSON.parse(text) as unknown);
		throw toApiError(res.status, text);
	}

	async get<K extends Kind>(
		kind: K,
		name: string,
		namespace?: string,
	): Promise<KindTypes[K] | undefined> {
		try {
			return (await this.request({
				method: HttpMethod.GET,
				path: this.path(kind, namespace, name),
			})) as KindTypes[K];
		} catch (e) {
			if (isNotFound(e)) return undefined;
			throw e;
		}
	}

	async list<K extends Kind>(
		kind: K,
		opts: { namespace?: string; labelSelector?: string; fieldSelector?: string } = {},
	): Promise<KindTypes[K][]> {
		const out: KindTypes[K][] = [];
		let token: string | undefined;
		do {
			const page = (await this.request({
				method: HttpMethod.GET,
				path: this.path(kind, opts.namespace),
				query: {
					labelSelector: opts.labelSelector,
					fieldSelector: opts.fieldSelector,
					limit: 200,
					continue: token,
				},
			})) as { items?: KindTypes[K][]; metadata?: { continue?: string } };
			out.push(...(page.items ?? []));
			token = page.metadata?.continue || undefined;
		} while (token);
		return out;
	}

	/** Server-side apply as `wcws-agent`. Force takes ownership of fields set by other managers. */
	async apply<K extends Kind>(kind: K, obj: KindTypes[K]): Promise<KindTypes[K]> {
		const info = KINDS[kind];
		const name = obj.metadata?.name;
		if (!name) throw new Error(`apply ${kind}: metadata.name is required`);
		const body = toWire(kind, { ...obj, apiVersion: info.apiVersion, kind });
		return (await this.request({
			method: HttpMethod.PATCH,
			path: this.path(kind, obj.metadata?.namespace, name),
			query: { fieldManager: FIELD_MANAGER, force: "true" },
			body,
			contentType: "application/apply-patch+yaml",
		})) as KindTypes[K];
	}

	async mergePatch<K extends Kind>(
		kind: K,
		name: string,
		namespace: string | undefined,
		patch: Record<string, unknown>,
	): Promise<KindTypes[K]> {
		return (await this.request({
			method: HttpMethod.PATCH,
			path: this.path(kind, namespace, name),
			query: { fieldManager: FIELD_MANAGER },
			body: patch,
			contentType: "application/merge-patch+json",
		})) as KindTypes[K];
	}

	async jsonPatch<K extends Kind>(
		kind: K,
		name: string,
		namespace: string | undefined,
		ops: { op: "add" | "replace" | "remove"; path: string; value?: unknown }[],
	): Promise<KindTypes[K]> {
		return (await this.request({
			method: HttpMethod.PATCH,
			path: this.path(kind, namespace, name),
			query: { fieldManager: FIELD_MANAGER },
			body: ops,
			contentType: "application/json-patch+json",
		})) as KindTypes[K];
	}

	/** Returns false when the object was already gone. */
	async delete(
		kind: Kind,
		name: string,
		namespace?: string,
		propagation: "Foreground" | "Background" = "Background",
	): Promise<boolean> {
		try {
			await this.request({
				method: HttpMethod.DELETE,
				path: this.path(kind, namespace, name),
				body: { apiVersion: "v1", kind: "DeleteOptions", propagationPolicy: propagation },
			});
			return true;
		} catch (e) {
			if (isNotFound(e)) return false;
			throw e;
		}
	}

	/**
	 * Opens a container log. Returns undefined while the container has not started (HTTP 400) or the
	 * pod is gone (404). Aborting `signal` ends the body iteration with an AbortError for the reader to expect.
	 */
	async openLog(
		namespace: string,
		pod: string,
		container: string,
		opts: { follow: boolean; tailLines?: number; sinceTime?: string; previous?: boolean },
		signal: AbortSignal,
	): Promise<AsyncIterable<Uint8Array> | undefined> {
		const url = new URL(
			`${this.server}/api/v1/namespaces/${namespace}/pods/${encodeURIComponent(pod)}/log`,
		);
		url.searchParams.set("container", container);
		url.searchParams.set("follow", String(opts.follow));
		if (opts.previous) url.searchParams.set("previous", "true");
		if (opts.tailLines) url.searchParams.set("tailLines", String(opts.tailLines));
		if (opts.sinceTime) url.searchParams.set("sinceTime", opts.sinceTime);
		const ctx = new RequestContext(url.toString(), HttpMethod.GET);
		await this.kc.applySecurityAuthentication(ctx);
		const res = await fetch(url, {
			method: "GET",
			headers: ctx.getHeaders(),
			signal,
			dispatcher: ctx.getDispatcher(),
		} as RequestInit);
		if (res.status === 400 || res.status === 404) {
			await res.body?.cancel();
			return undefined;
		}
		if (!res.ok || !res.body) throw toApiError(res.status, await res.text());
		return res.body as unknown as AsyncIterable<Uint8Array>;
	}

	version(): Promise<{ gitVersion: string }> {
		return this.request({
			method: HttpMethod.GET,
			path: "/version",
			timeoutMs: 10_000,
		}) as Promise<{
			gitVersion: string;
		}>;
	}

	/** True when the API group/version is served (used to detect the Traefik CRDs and metrics API). */
	async hasApi(groupVersion: string): Promise<boolean> {
		try {
			await this.request({
				method: HttpMethod.GET,
				path: `/apis/${groupVersion}`,
				timeoutMs: 10_000,
			});
			return true;
		} catch (e) {
			if (isNotFound(e)) return false;
			throw e;
		}
	}

	async podMetrics(): Promise<PodMetrics[]> {
		const out: PodMetrics[] = [];
		let token: string | undefined;
		do {
			const page = (await this.request({
				method: HttpMethod.GET,
				path: "/apis/metrics.k8s.io/v1beta1/pods",
				query: { labelSelector: "wcws.io/managed=true", limit: 200, continue: token },
			})) as { items?: PodMetrics[]; metadata?: { continue?: string } };
			out.push(...(page.items ?? []));
			token = page.metadata?.continue || undefined;
		} while (token);
		return out;
	}
}

const RESERVED_WORD_FIELDS: Partial<Record<Kind, Record<string, string>>> = {
	NetworkPolicy: { _from: "from" },
	LimitRange: { _default: "default" },
};

/**
 * client-node models rename JS-reserved fields (`from`, `default`) to `_from`/`_default`. The raw
 * wire format uses the original names. Only kinds whose bodies hold no user-chosen keys are rewritten,
 * so a Secret key called `_from` can never be mangled.
 */
function toWire(kind: Kind, value: unknown): unknown {
	const renames = RESERVED_WORD_FIELDS[kind];
	return renames ? rename(value, renames) : value;
}

function rename(value: unknown, renames: Record<string, string>): unknown {
	if (Array.isArray(value)) return value.map((v) => rename(v, renames));
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([k, v]) => [renames[k] ?? k, rename(v, renames)]),
	);
}

function requireNs(kind: Kind, namespace: string | undefined): string {
	if (!namespace) throw new Error(`${kind} is namespaced: a namespace is required`);
	return namespace;
}

function toApiError(status: number, text: string): K8sApiError {
	try {
		const parsed = JSON.parse(text) as { reason?: string; message?: string };
		return new K8sApiError(status, parsed.reason ?? `HTTP ${status}`, parsed.message ?? text);
	} catch {
		return new K8sApiError(status, `HTTP ${status}`, text.slice(0, 500));
	}
}

function isTransientNetworkError(e: unknown): boolean {
	if (!(e instanceof Error)) return false;
	const code = (e.cause as { code?: string } | undefined)?.code;
	return (
		e.name === "TimeoutError" ||
		code === "ECONNRESET" ||
		code === "ECONNREFUSED" ||
		code === "UND_ERR_SOCKET" ||
		code === "UND_ERR_CONNECT_TIMEOUT"
	);
}
