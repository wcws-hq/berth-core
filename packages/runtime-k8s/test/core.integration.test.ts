import { LABELS, scopeName } from "@wcws/runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { K8sRuntime } from "../src/index";
import {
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

describe.skipIf(!clusterAvailable)(suiteTitle("core deploy on kind"), () => {
	const scope = newScope();
	const ns = scopeName(scope);
	const api = adminApi();
	let rt: K8sRuntime;

	beforeAll(async () => {
		rt = await createRuntime();
		await rt.prepare({ httpPort: 80, httpsPort: 443 });
	});
	afterAll(async () => {
		await deleteScope(scope);
	});

	it("reports cluster info and answers ping", async () => {
		await rt.ping();
		const info = await rt.info();
		expect(info.kubernetesVersion).toMatch(/^v1\.\d+\./);
		expect(info.clusterName).toBe("kind-wcws-dev");
		expect(info.cpus).toBeGreaterThan(0);
		expect(info.memoryMiB).toBeGreaterThan(0);
	});

	it("deploys a non-root image, reaches it through the ingress, and hardens the namespace", async () => {
		const desired = desiredWorkload(scope, "whoami", {
			spec: { domains: [{ host: "whoami.k8s.localhost", port: 8080, https: false }] },
		});
		const progress = hooks();
		const status = await rt.apply(desired, progress.hooks);
		expect(status.phase).toBe("running");
		expect(status.readyReplicas).toBe(1);
		expect(status.revisionId).toBe(desired.revisionId);

		const res = await eventually(
			async () => {
				const r = await ingressGet("whoami.k8s.localhost");
				return r.status === 200 ? r : undefined;
			},
			{ what: "whoami through the ingress on 127.0.0.1" },
		);
		expect(res.body).toContain("Name: whoami");

		const namespace = await api.get("Namespace", ns);
		const labels = namespace?.metadata?.labels ?? {};
		expect(labels["pod-security.kubernetes.io/enforce"]).toBe("restricted");
		expect(labels["pod-security.kubernetes.io/audit"]).toBe("restricted");
		expect(labels["pod-security.kubernetes.io/warn"]).toBe("restricted");
		expect((await api.get("ResourceQuota", "wcws-quota", ns))?.spec?.hard?.pods).toBe("200");
		expect(await api.get("LimitRange", "wcws-limits", ns)).toBeDefined();
		const policies = (await api.list("NetworkPolicy", { namespace: ns })).map(
			(p) => p.metadata?.name,
		);
		expect(policies).toEqual(
			expect.arrayContaining([
				"wcws-default-deny",
				"wcws-allow-same-namespace",
				"wcws-allow-ingress-controller",
				"wcws-allow-dns",
				"wcws-allow-internet-egress",
			]),
		);

		const sa = await api.get("ServiceAccount", "whoami", ns);
		expect(sa?.automountServiceAccountToken).toBe(false);
		const pods = await api.list("Pod", { namespace: ns, labelSelector: `${LABELS.name}=whoami` });
		expect(pods).toHaveLength(1);
		const container = pods[0]?.spec?.containers[0];
		expect(container?.securityContext).toMatchObject({
			allowPrivilegeEscalation: false,
			runAsNonRoot: true,
			runAsUser: 10001,
			capabilities: { drop: ["ALL"] },
			seccompProfile: { type: "RuntimeDefault" },
		});
		expect(pods[0]?.spec?.automountServiceAccountToken).toBe(false);
		expect(progress.log.length).toBeGreaterThan(0);

		const [reported] = await rt.status([desired]);
		expect(reported?.phase).toBe("running");
	});

	it("serves https with the default certificate and redirects plain http", async () => {
		const desired = desiredWorkload(scope, "secure", {
			spec: { domains: [{ host: hostFor(scope, "secure"), port: 8080, https: true }] },
		});
		await rt.apply(desired, hooks().hooks);
		const tls = await eventually(
			async () => {
				const r = await ingressGet(hostFor(scope, "secure"), "/", { tls: true });
				return r.status === 200 ? r : undefined;
			},
			{ what: "https route" },
		);
		expect(tls.body).toContain("Name: secure");
		// Traefik batches provider updates (about 2 s), so the redirect router can lag the TLS one.
		const plain = await eventually(
			async () => {
				const r = await ingressGet(hostFor(scope, "secure"));
				return r.status === 404 ? undefined : r;
			},
			{ what: "http redirect route" },
		);
		expect(plain.status).toBe(301);
		expect(plain.headers.location).toBe(`https://${hostFor(scope, "secure")}/`);
	});

	it("keeps internal workloads off the ingress", async () => {
		const desired = desiredWorkload(scope, "internal", {
			spec: {
				exposure: "internal",
				domains: [{ host: hostFor(scope, "internal"), port: 8080, https: false }],
			},
		});
		await rt.apply(desired, hooks().hooks);
		expect(
			await api.list("Ingress", { namespace: ns, labelSelector: `${LABELS.name}=internal` }),
		).toHaveLength(0);
		const svc = await api.get("Service", "internal", ns);
		expect(svc?.spec?.type).toBe("ClusterIP");
		expect((await ingressGet(hostFor(scope, "internal"))).status).toBe(404);
	});

	it("refuses specs that violate policy before touching the cluster", async () => {
		const desired = desiredWorkload(scope, "badpolicy", {
			spec: { security: { profile: "restricted", capabilitiesAdd: ["CHOWN"] } },
		});
		await expect(rt.apply(desired, hooks().hooks)).rejects.toThrow(
			/CAPABILITY_DENIED|requires the baseline profile/,
		);
		expect(await api.get("Deployment", "badpolicy", ns)).toBeUndefined();
	});

	it("restricts how a namespace's Pod Security level changes with baseline workloads", async () => {
		const baseline = desiredWorkload(scope, "needsbaseline", {
			podSecurityEnforce: "baseline",
			spec: { security: { profile: "baseline", capabilitiesAdd: ["CHOWN"] } },
		});
		await rt.apply(baseline, hooks().hooks);
		expect(
			(await api.get("Namespace", ns))?.metadata?.labels?.["pod-security.kubernetes.io/enforce"],
		).toBe("baseline");
		// Another restricted workload does not tighten it while the baseline one still lives there.
		await rt.apply(desiredWorkload(scope, "stillrestricted"), hooks().hooks);
		expect(
			(await api.get("Namespace", ns))?.metadata?.labels?.["pod-security.kubernetes.io/enforce"],
		).toBe("baseline");
		await rt.remove(baseline, { purgeVolumes: false });
		await rt.apply(desiredWorkload(scope, "stillrestricted"), hooks().hooks);
		expect(
			(await api.get("Namespace", ns))?.metadata?.labels?.["pod-security.kubernetes.io/enforce"],
		).toBe("restricted");
	});
});
