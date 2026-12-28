import type { V1Deployment } from "@kubernetes/client-node";
import {
	canaryServiceName,
	LABELS,
	parseCanaryBackend,
	revisionTag,
	scopeName,
} from "@wcws/runtime";
import { DesiredWorkloadSchema } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { promotionPatch } from "../src/canary";
import { buildDeployment, buildWeightedRouting, planStrategy } from "../src/index";
import { weightedLegs } from "../src/manifests/routing";
import { ANNOTATIONS, CANARY_LABEL, DEPLOYMENT_LABEL, objectNames } from "../src/names";

const slo = { steps: [10, 50], observeSec: 30 };
const domains = [{ host: "api.example.com", port: 8080, https: false }];

function desired(
	revisionId = "rev_2",
	strategy: Record<string, unknown> = { type: "canary", slo },
) {
	return DesiredWorkloadSchema.parse({
		workloadId: "svc_abc123",
		revisionId,
		orgSlug: "acme",
		projectSlug: "shop",
		environmentSlug: "prod",
		name: "api",
		image: "registry.example/api:1.2.3",
		spec: { replicas: 4, ports: [{ container: 8080 }], domains, strategy },
	});
}

const ref = {
	workloadId: "svc_abc123",
	orgSlug: "acme",
	projectSlug: "shop",
	environmentSlug: "prod",
	name: "api",
};

describe("weighted legs", () => {
	it("splits the traffic between both legs", () => {
		expect(weightedLegs("api", "api-canary-x", 80, 25)).toEqual([
			{ name: "api", kind: "Service", port: 80, weight: 75 },
			{ name: "api-canary-x", kind: "Service", port: 80, weight: 25 },
		]);
	});

	it("leaves the canary leg out at 0% and the stable leg out at 100%", () => {
		expect(weightedLegs("api", "c", 80, 0)).toEqual([
			{ name: "api", kind: "Service", port: 80, weight: 100 },
		]);
		expect(weightedLegs("api", "c", 80, 100)).toEqual([
			{ name: "c", kind: "Service", port: 80, weight: 100 },
		]);
	});

	it("renders the held canary of a stepped rollout at 0% in the weighted routing", () => {
		const { services } = buildWeightedRouting(desired(), 0);
		expect(services[0]?.spec).toEqual({
			weighted: {
				services: [{ name: "api", kind: "Service", port: 8080, weight: 100 }],
			},
		});
	});
});

describe("canary service names", () => {
	it("carries the revision so the ingress access log says which revision answered", () => {
		const name = canaryServiceName("api", "rev_2");
		expect(name).toBe(objectNames.canaryService(ref, "rev_2"));
		// The controller logs `<namespace>-<service>-<port>`; the requests module reads the leg from what follows the workload prefix.
		const ns = scopeName(ref);
		const logged = `${ns}-${name}-8080`;
		const rest = logged.slice(`${ns}-api-`.length);
		expect(parseCanaryBackend(rest)).toEqual({ role: "canary", tag: revisionTag("rev_2") });
		expect(parseCanaryBackend("8080")).toBeNull();
	});
});

describe("promotionPatch", () => {
	const canaryDeployment = buildDeployment(desired(), {
		name: objectNames.canary(ref),
		replicas: 2,
		strategy: "RollingUpdate",
		hasEnvSecret: false,
		hasPullSecret: false,
		progressDeadlineSeconds: 300,
		extraLabels: { [CANARY_LABEL]: "true" },
	});

	it("turns the stable Deployment into the canary's revision with all replicas", () => {
		const ops = promotionPatch(canaryDeployment, "api");
		const template = ops.find((o) => o.path === "/spec/template")?.value as {
			metadata: { labels: Record<string, string> };
		};
		expect(template.metadata.labels[DEPLOYMENT_LABEL]).toBe("api");
		expect(template.metadata.labels[CANARY_LABEL]).toBeUndefined();
		expect(template.metadata.labels[LABELS.revision]).toBe("rev_2");
		expect(ops.find((o) => o.path === "/spec/replicas")?.value).toBe(4);
		expect(ops).toContainEqual({
			op: "add",
			path: `/metadata/annotations/${ANNOTATIONS.revisionId.replace("/", "~1")}`,
			value: "rev_2",
		});
		expect(ops).toContainEqual({
			op: "add",
			path: `/metadata/labels/${LABELS.revision.replace("/", "~1")}`,
			value: "rev_2",
		});
	});

	it("does not touch the canary deployment it reads", () => {
		const before = JSON.stringify(canaryDeployment);
		promotionPatch(canaryDeployment, "api");
		expect(JSON.stringify(canaryDeployment)).toBe(before);
	});
});

describe("strategy planning for a traffic policy", () => {
	const running: V1Deployment[] = [
		{
			metadata: { name: "api", labels: {}, annotations: {} },
			spec: { replicas: 4, selector: { matchLabels: {} }, template: {} },
		},
	];

	it("holds a canary when a stable revision runs and the workload has a domain", () => {
		expect(planStrategy(desired(), running).kind).toBe("canary");
	});

	it("deploys normally when nothing runs yet, so there is nothing to compare against", () => {
		const plan = planStrategy(desired(), []);
		expect(plan.kind).toBe("rolling");
		expect(plan.note).toMatch(/no running stable version/);
	});
});
