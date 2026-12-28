import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { edgeBindAddress, externalEdge } from "../src/runtime-factory";

describe("edge proxy bind address", () => {
	it("keeps the runtime default (loopback) when nothing is set", () => {
		expect(edgeBindAddress({})).toBeUndefined();
		expect(edgeBindAddress({ WCWS_EDGE_BIND: "  " })).toBeUndefined();
	});

	it("accepts an IPv4 or IPv6 address", () => {
		expect(edgeBindAddress({ WCWS_EDGE_BIND: "0.0.0.0" })).toBe("0.0.0.0");
		expect(edgeBindAddress({ WCWS_EDGE_BIND: " 10.1.2.3 " })).toBe("10.1.2.3");
		expect(edgeBindAddress({ WCWS_EDGE_BIND: "::" })).toBe("::");
	});

	it("refuses anything that is not an IP address, so a typo cannot silently expose or hide the proxy", () => {
		expect(() => edgeBindAddress({ WCWS_EDGE_BIND: "all" })).toThrow(/must be an IP address/);
		expect(() => edgeBindAddress({ WCWS_EDGE_BIND: "example.com" })).toThrow(
			/must be an IP address/,
		);
	});

	it("is set to listen publicly by the systemd unit that installs the agent on a server", () => {
		const unit = readFileSync(
			join(dirname(fileURLToPath(import.meta.url)), "../../../deploy/agent/wcws-agent.service"),
			"utf8",
		);
		expect(unit).toMatch(/^Environment=WCWS_EDGE_BIND=0\.0\.0\.0$/m);
	});
});

describe("external edge proxy", () => {
	const gateway = "https://berth.example.com:4443";

	it("is off unless the environment names a proxy container, whatever else the machine looks like", () => {
		expect(externalEdge({}, gateway)).toBeUndefined();
		expect(externalEdge({ WCWS_EDGE_EXTERNAL_CONTAINER: "  " }, gateway)).toBeUndefined();
		expect(
			externalEdge({ WCWS_EDGE_BIND: "0.0.0.0", NODE_ENV: "production" }, gateway),
		).toBeUndefined();
	});

	it("uses the named container and reserves the control plane's own host name", () => {
		expect(
			externalEdge({ WCWS_EDGE_EXTERNAL_CONTAINER: " wcws-control-traefik " }, gateway),
		).toEqual({
			container: "wcws-control-traefik",
			reservedHosts: ["berth.example.com"],
		});
	});

	it("reserves nothing before the node is enrolled and has no gateway address", () => {
		expect(externalEdge({ WCWS_EDGE_EXTERNAL_CONTAINER: "proxy" }, undefined)).toEqual({
			container: "proxy",
			reservedHosts: [],
		});
	});

	it("refuses a value that is not a container name", () => {
		for (const bad of ["a b", "-x", "x/y", "x;y", "a".repeat(129)]) {
			expect(() => externalEdge({ WCWS_EDGE_EXTERNAL_CONTAINER: bad }, gateway)).toThrow(
				/must be a container name/,
			);
		}
	});

	it("refuses to be combined with WCWS_EDGE_BIND, which would publish a second proxy", () => {
		expect(() =>
			externalEdge({ WCWS_EDGE_EXTERNAL_CONTAINER: "proxy", WCWS_EDGE_BIND: "0.0.0.0" }, gateway),
		).toThrow(/cannot both be set/);
	});

	it("is not part of the unit template, so installs without the setting keep their unit exactly", () => {
		const unit = readFileSync(
			join(dirname(fileURLToPath(import.meta.url)), "../../../deploy/agent/wcws-agent.service"),
			"utf8",
		);
		expect(unit).not.toContain("WCWS_EDGE_EXTERNAL_CONTAINER");
	});
});
