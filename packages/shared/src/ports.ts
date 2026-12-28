import { z } from "zod";
import { port } from "./patterns";

/** Ports the platform itself, Docker or Kubernetes listen on. A workload never publishes them. */
export const RESERVED_HOST_PORTS: Readonly<Record<number, string>> = {
	80: "the HTTP edge proxy",
	443: "the HTTPS edge proxy",
	2375: "the Docker Engine API",
	2376: "the Docker Engine API (TLS)",
	2377: "Docker Swarm management",
	2379: "etcd",
	2380: "etcd",
	4100: "the Berth API",
	4443: "the Berth agent gateway",
	4789: "Docker overlay networking",
	5432: "PostgreSQL used by the platform",
	6443: "the Kubernetes API server",
	7946: "Docker overlay networking",
	8080: "the platform web and test services",
	8088: "the local edge proxy HTTP port",
	8443: "the local edge proxy HTTPS port",
	10250: "the kubelet",
	10255: "the kubelet (read only)",
	10257: "the Kubernetes controller manager",
	10259: "the Kubernetes scheduler",
};

/** First host port that is not privileged. */
export const PRIVILEGED_PORT_LIMIT = 1024;
/** Default Kubernetes NodePort range. A published port on a Kubernetes node is used verbatim as the NodePort. */
export const K8S_NODEPORT_MIN = 30_000;
export const K8S_NODEPORT_MAX = 32_767;

export const LOOPBACK_BIND_ADDRESS = "127.0.0.1";
export const ALL_INTERFACES_BIND_ADDRESS = "0.0.0.0";

const IPV4_RE =
	/^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;

export const PublishSchema = z.object({
	hostPort: port,
	/** Defaults to loopback. Anything but loopback needs the organization policy. */
	bindAddress: z.string().regex(IPV4_RE, "must be an IPv4 address").optional(),
});
export type Publish = z.infer<typeof PublishSchema>;

/** The slice of the organization policy a node needs to refuse a published port, delivered with each workload. */
export const PublishPolicySchema = z.object({
	allowPublishedPorts: z.boolean().default(false),
	allowAllInterfaces: z.boolean().default(false),
	allowPrivilegedPorts: z.boolean().default(false),
});
export type PublishPolicy = z.infer<typeof PublishPolicySchema>;

export function effectiveBindAddress(publish: Publish): string {
	return publish.bindAddress ?? LOOPBACK_BIND_ADDRESS;
}

/** Two published ports collide when they share protocol and host port and either binds every interface or both bind the same address. */
export function publishConflicts(
	a: { protocol: string; hostPort: number; bind: string },
	b: { protocol: string; hostPort: number; bind: string },
): boolean {
	if (a.protocol !== b.protocol || a.hostPort !== b.hostPort) return false;
	return (
		a.bind === b.bind ||
		a.bind === ALL_INTERFACES_BIND_ADDRESS ||
		b.bind === ALL_INTERFACES_BIND_ADDRESS
	);
}
