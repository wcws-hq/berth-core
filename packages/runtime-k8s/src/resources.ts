import type { V1PersistentVolumeClaim, V1Pod } from "@kubernetes/client-node";
import { isManagedLabels, LABELS } from "@wcws/runtime";
import { MAX_RESOURCE_ITEMS, type NodeResources } from "@wcws/shared";
import type { Ctx } from "./context";
import { parseQuantity } from "./quantity";

const MAX_NAMESPACES = 200;

function podRow(pod: V1Pod) {
	const statuses = pod.status?.containerStatuses ?? [];
	return {
		namespace: pod.metadata?.namespace ?? "",
		name: pod.metadata?.name ?? "unknown",
		phase: pod.status?.phase ?? "Unknown",
		ready: `${statuses.filter((s) => s.ready).length}/${pod.spec?.containers.length ?? statuses.length}`,
		restarts: statuses.reduce((n, s) => n + s.restartCount, 0),
		node: pod.spec?.nodeName ?? null,
	};
}

function pvcRow(pvc: V1PersistentVolumeClaim) {
	const requested = pvc.spec?.resources?.requests?.storage;
	let requestedBytes: number | null = null;
	try {
		requestedBytes = requested ? parseQuantity(requested) : null;
	} catch {
		requestedBytes = null;
	}
	return {
		namespace: pvc.metadata?.namespace ?? "",
		name: pvc.metadata?.name ?? "unknown",
		phase: pvc.status?.phase ?? "Unknown",
		storageClass: pvc.spec?.storageClassName ?? null,
		requestedBytes,
	};
}

/** Namespaces Berth manages, with their pods and volume claims. Kubernetes has no host-level engine objects to list. */
export async function summarizeResources(ctx: Ctx): Promise<NodeResources> {
	const namespaces = (
		await ctx.api.list("Namespace", { labelSelector: `${LABELS.managed}=true` })
	).slice(0, MAX_NAMESPACES);
	const perNamespace = await Promise.all(
		namespaces.map(async (ns) => {
			const name = ns.metadata?.name ?? "";
			const [pods, pvcs] = await Promise.all([
				ctx.api.list("Pod", { namespace: name }),
				ctx.api.list("PersistentVolumeClaim", { namespace: name }),
			]);
			return { ns, name, pods: pods.map(podRow), pvcs: pvcs.map(pvcRow) };
		}),
	);
	const pods = perNamespace.flatMap((n) => n.pods);
	const pvcs = perNamespace.flatMap((n) => n.pvcs);
	return {
		runtime: "kubernetes",
		truncated: pods.length > MAX_RESOURCE_ITEMS || pvcs.length > MAX_RESOURCE_ITEMS,
		containers: [],
		images: [],
		volumes: [],
		networks: [],
		disk: null,
		kubernetes: {
			namespaces: perNamespace.map((n) => ({
				name: n.name,
				managed: isManagedLabels(n.ns.metadata?.labels),
				pods: n.pods.length,
				pvcs: n.pvcs.length,
			})),
			pods: pods.slice(0, MAX_RESOURCE_ITEMS),
			pvcs: pvcs.slice(0, MAX_RESOURCE_ITEMS),
		},
	};
}
