import { ServiceSpecSchema } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { reservedHostViolations } from "./reserved-hosts";

const NODE = "nod_unit";
const BASE_SPEC = sampleSpec(NODE, {});

function specWith(extra: Record<string, unknown>) {
	return ServiceSpecSchema.parse({ ...BASE_SPEC, ...extra });
}
const domain = (host: string, extra: Record<string, unknown> = {}) => ({
	host,
	port: 80,
	path: "/",
	https: false,
	...extra,
});

describe("reservedHostViolations", () => {
	it("finds nothing when no host is reserved, which is every install that did not turn single-server mode on", () => {
		expect(
			reservedHostViolations(specWith({ domains: [domain("berth.example.com")] }), []),
		).toEqual([]);
	});

	it("refuses a domain equal to the control plane's host, whatever its case", () => {
		const violations = reservedHostViolations(
			specWith({ domains: [domain("app.example.com"), domain("berth.example.com")] }),
			["Berth.Example.com"],
		);
		expect(violations.map((v) => [v.code, v.path])).toEqual([
			["DOMAIN_RESERVED", "domains.1.host"],
		]);
		expect(violations[0]?.severity).toBe("error");
	});

	it("refuses a redirect that starts at the control plane's host and a www redirect that would", () => {
		const fromRedirect = reservedHostViolations(
			specWith({
				domains: [domain("app.example.com")],
				redirects: [{ fromHost: "berth.example.com", toUrl: "https://app.example.com/" }],
			}),
			["berth.example.com"],
		);
		expect(fromRedirect.map((v) => [v.code, v.path])).toEqual([
			["REDIRECT_HOST_RESERVED", "redirects.0.fromHost"],
		]);
		const www = reservedHostViolations(
			specWith({ domains: [domain("example.com")], wwwRedirect: "to-root" }),
			["www.example.com"],
		);
		expect(www.map((v) => [v.code, v.path])).toEqual([["REDIRECT_HOST_RESERVED", "wwwRedirect"]]);
	});

	it("leaves other hosts and wildcards alone: the UI route outranks any wildcard on the proxy", () => {
		expect(
			reservedHostViolations(
				specWith({
					domains: [
						domain("*.example.com", { wildcard: true, https: true, dnsProviderId: "dns_1" }),
					],
				}),
				["berth.example.com"],
			),
		).toEqual([]);
	});
});

describe("single-server mode: the control plane's host stays the control plane's", () => {
	let h: Harness;
	let owner: Actor;
	let envId: string;
	let nodeId: string;

	beforeAll(async () => {
		h = await createHarness({
			WCWS_SINGLE_SERVER: "1",
			WCWS_BASE_URL: "http://berth.example.com:4100",
		});
		const orgId = await h.createOrg("Reserved");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Reserved" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
	});
	afterAll(async () => {
		await h.close();
	});

	const refusal = async (fn: () => Promise<unknown>) => {
		try {
			await fn();
		} catch (e) {
			return e instanceof Error ? e.message : String(e);
		}
		return "";
	};

	it("refuses to create a service on the control plane's host", async () => {
		const message = await refusal(() =>
			owner.caller.service.create({
				environmentId: envId,
				name: "takeover",
				spec: sampleSpec(nodeId, { domains: [domain("berth.example.com")] }),
			}),
		);
		expect(message).toContain("domains.0.host");
		expect(message).toContain("address of this control plane");
	});

	it("refuses to move an existing service onto it with an update", async () => {
		const created = await owner.caller.service.create({
			environmentId: envId,
			name: "fine",
			spec: sampleSpec(nodeId, { domains: [domain("app.example.com")] }),
		});
		const message = await refusal(() =>
			owner.caller.service.update({
				id: created.id,
				spec: sampleSpec(nodeId, { domains: [domain("berth.example.com")] }),
			}),
		);
		expect(message).toContain("address of this control plane");
	});

	it("still allows other hosts", async () => {
		const created = await owner.caller.service.create({
			environmentId: envId,
			name: "other",
			spec: sampleSpec(nodeId, { domains: [domain("shop.example.com")] }),
		});
		expect(created.spec.domains[0]?.host).toBe("shop.example.com");
	});
});

describe("without single-server mode", () => {
	let h: Harness;
	let owner: Actor;

	beforeAll(async () => {
		h = await createHarness({ WCWS_BASE_URL: "http://berth.example.com:4100" });
		const orgId = await h.createOrg("Open");
		owner = await h.addUser(orgId, "owner");
	});
	afterAll(async () => {
		await h.close();
	});

	it("keeps accepting the host, exactly as before this release", async () => {
		const nodeId = await h.addNode(owner.orgId);
		const project = await owner.caller.project.create({ name: "Open" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		const created = await owner.caller.service.create({
			environmentId: env.id,
			name: "legacy",
			spec: sampleSpec(nodeId, { domains: [domain("berth.example.com")] }),
		});
		expect(created.spec.domains[0]?.host).toBe("berth.example.com");
	});
});
