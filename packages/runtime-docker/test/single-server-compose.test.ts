import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EDGE_NETWORK } from "@wcws/runtime";
import { REDIRECT_ROUTER_PRIORITY } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
	COMPONENTS,
	DOCKER_LABELS,
	EDGE_CERTS_MOUNT,
	EDGE_CERTS_VOLUME,
	EXTERNAL_EDGE_HTTP_PORT,
	EXTERNAL_EDGE_HTTPS_PORT,
	EXTERNAL_ROUTE_PREFIX,
} from "../src/constants";
import { buildEdgeProxyOptions, buildTraefikDynamicConfig } from "../src/traefik";

const DEPLOY = join(dirname(fileURLToPath(import.meta.url)), "../../../deploy");
const read = (path: string) => readFileSync(join(DEPLOY, path), "utf8");

type Service = {
	command?: string[];
	ports?: string[];
	labels?: Record<string, string>;
	volumes?: string[];
	networks?: Record<string, unknown> | string[];
	container_name?: string;
	image?: string;
	environment?: Record<string, string>;
};
type Compose = {
	services: Record<string, Service>;
	networks?: Record<string, { name?: string; labels?: Record<string, string> }>;
	volumes?: Record<string, { name?: string; labels?: Record<string, string> }>;
};

const base = parse(read("docker-compose.prod.yml")) as Compose;
const single = parse(read("docker-compose.single-server.yml")) as Compose;
const baseTraefik = base.services.traefik as Service;
const singleTraefik = single.services.traefik as Service;
const flagName = (flag: string) => flag.split("=")[0] ?? flag;

describe("the single-server compose override", () => {
	it("adds no second proxy and publishes no second set of ports: the one Traefik serves the UI and the apps", () => {
		expect(Object.keys(single.services).sort()).toEqual(["control-plane", "traefik"]);
		expect(singleTraefik.ports).toBeUndefined();
		expect(baseTraefik.ports).toHaveLength(2);
		const published = (baseTraefik.ports ?? []).map((p) => p.split(":").slice(-2).join(":"));
		expect(published.filter((p) => p.endsWith(":8080"))).toHaveLength(1);
		expect(published.filter((p) => p.endsWith(":8443"))).toHaveLength(1);
		const proxies = Object.values(base.services).filter((s) =>
			s.command?.some((f) => f.startsWith("--entrypoints.")),
		);
		expect(proxies).toHaveLength(1);
	});

	it("restates the whole Traefik command, because a merged command replaces the base one", () => {
		// Flags the single-server command leaves out on purpose, each with its reason (see the comment in the override).
		const left = [
			// the http to https redirect is a router for the control plane's host (apps keep their own http routes)
			"--entrypoints.web.http.redirections.entryPoint.to",
			"--entrypoints.web.http.redirections.entryPoint.scheme",
			// no entrypoint-wide resolver, so apps with their own certificate never trigger Let's Encrypt
			"--entrypoints.websecure.http.tls.certResolver",
		];
		const overrideFlags = (singleTraefik.command ?? []).map(flagName);
		const missing = (baseTraefik.command ?? [])
			.map(flagName)
			.filter((flag) => !overrideFlags.includes(flag) && !left.includes(flag));
		expect(missing).toEqual([]);
		for (const flag of left) expect(overrideFlags).not.toContain(flag);
		expect(singleTraefik.command).toContain("--providers.file.directory=/etc/traefik/routes");
	});

	it("listens on the entrypoints and ports the agent's external mode expects", () => {
		const command = singleTraefik.command ?? [];
		expect(command).toContain(`--entrypoints.web.address=:${EXTERNAL_EDGE_HTTP_PORT}`);
		expect(command).toContain(`--entrypoints.websecure.address=:${EXTERNAL_EDGE_HTTPS_PORT}`);
		expect(baseTraefik.ports?.[0]).toMatch(new RegExp(`:${EXTERNAL_EDGE_HTTP_PORT}$`));
		expect(baseTraefik.ports?.[1]).toMatch(new RegExp(`:${EXTERNAL_EDGE_HTTPS_PORT}$`));
	});

	it("writes the access log in the agent's format, to the file the agent reads", () => {
		const own = buildEdgeProxyOptions({
			bindAddress: "0.0.0.0",
			httpPort: 80,
			httpsPort: 443,
			dynamicDir: "/x",
			accessLogDir: "/y",
		}).options.Cmd?.filter((flag) => flag.startsWith("--accesslog"));
		const mine = (singleTraefik.command ?? []).filter((flag) => flag.startsWith("--accesslog"));
		expect([...mine].sort()).toEqual([...(own ?? [])].sort());
	});

	it("joins the wcws-edge network under its exact name and labels, and mounts the routes, certificates and access log", () => {
		expect(single.networks?.["wcws-edge"]?.name).toBe(EDGE_NETWORK);
		expect(single.networks?.["wcws-edge"]?.labels).toMatchObject({
			"wcws.io/managed": "true",
			[DOCKER_LABELS.component]: "edge-network",
		});
		expect(singleTraefik.networks).toHaveProperty("wcws-edge");
		const volumes = singleTraefik.volumes ?? [];
		expect(volumes.some((v) => v.endsWith("/traefik/dynamic:/etc/traefik/routes:ro"))).toBe(true);
		expect(volumes.some((v) => v.endsWith("/edge-access:/var/log/traefik"))).toBe(true);
		expect(volumes).toContain(`edge-certs:${EDGE_CERTS_MOUNT}:ro`);
		expect(single.volumes?.["edge-certs"]?.name).toBe(EDGE_CERTS_VOLUME);
		expect(single.volumes?.["edge-certs"]?.labels?.[DOCKER_LABELS.component]).toBe("edge-certs");
		expect(COMPONENTS.edgeProxy).toBe("edge-proxy");
	});

	it("labels the proxy with the settings the agent reads, naming the resolver it really has", () => {
		const labels = singleTraefik.labels ?? {};
		const resolver = labels[DOCKER_LABELS.resolver];
		expect(resolver).toBe("le");
		expect(labels[DOCKER_LABELS.acme]).toBe("true");
		expect(labels[DOCKER_LABELS.dnsResolvers]).toBe("");
		expect(labels[DOCKER_LABELS.httpsPort]).toContain("WCWS_HTTPS_PORT");
		expect(
			(singleTraefik.command ?? []).some((f) =>
				f.startsWith(`--certificatesresolvers.${resolver}.acme.`),
			),
		).toBe(true);
	});

	it("names the container the installer gives the agent, and tells the control plane it is in single-server mode", () => {
		expect(singleTraefik.container_name).toBe("wcws-control-traefik");
		expect(read("release/lib.sh")).toContain("SS_PROXY_CONTAINER=wcws-control-traefik");
		expect(single.services["control-plane"]?.environment?.WCWS_SINGLE_SERVER).toBe("1");
		expect(base.services["control-plane"]?.environment).not.toHaveProperty("WCWS_SINGLE_SERVER");
	});
});

describe("the control plane's route file in single-server mode", () => {
	/** Go templates with `env` calls only, which is all the file uses, rendered with a fixed environment. */
	const rendered = read("traefik/dynamic.single-server.yml").replace(
		/\{\{\s*env "([A-Z_]+)"\s*\}\}/g,
		(_m, name: string) =>
			({ WCWS_DOMAIN: "berth.example.com", WCWS_HTTPS_PORT: "443" })[name] ?? "",
	);
	const config = parse(rendered) as {
		http: {
			routers: Record<
				string,
				{ rule: string; priority?: number; entryPoints: string[]; observability?: unknown }
			>;
			middlewares: Record<string, { redirectScheme: { port: string; scheme: string } }>;
		};
	};

	it("uses nothing but env substitutions, so no template conditional can break the file", () => {
		const templates = read("traefik/dynamic.single-server.yml")
			.split("\n")
			.filter((line) => !line.trimStart().startsWith("#"))
			.join("\n")
			.match(/\{\{[^}]*\}\}/g);
		expect(templates?.length).toBeGreaterThan(0);
		expect(templates?.every((t) => /^\{\{\s*env "[A-Z_]+"\s*\}\}$/.test(t))).toBe(true);
	});

	it("outranks every route an app can have, whatever its host", () => {
		const longest = buildTraefikDynamicConfig({
			ref: {
				workloadId: "w",
				orgSlug: "o",
				projectSlug: "p",
				environmentSlug: "e",
				name: "web",
			},
			domains: [
				{
					host: `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`,
					port: 80,
					path: `/${"p".repeat(200)}`,
					https: true,
				},
			],
			httpsPort: 443,
			acme: true,
			targets: { kind: "single", servers: ["c"] },
		});
		const tenantMax = Math.max(
			REDIRECT_ROUTER_PRIORITY,
			...Object.values(longest.http.routers).map((r) => r.rule.length),
		);
		for (const name of ["wcws-ui", "wcws-deploy-hook", "wcws-ui-http"]) {
			expect(config.http.routers[name]?.priority ?? 0).toBeGreaterThan(tenantMax);
		}
		const hook = config.http.routers["wcws-deploy-hook"]?.priority ?? 0;
		expect(hook).toBeGreaterThan(config.http.routers["wcws-ui"]?.priority ?? 0);
	});

	it("keeps the UI and the deploy hook out of the apps' access log", () => {
		for (const name of ["wcws-ui", "wcws-deploy-hook", "wcws-ui-http"]) {
			expect(config.http.routers[name]?.observability).toEqual({ accessLogs: false });
		}
	});

	it("redirects http to https for the control plane's host only, as a router, and leaves the apps' own http routes alone", () => {
		const http = config.http.routers["wcws-ui-http"];
		expect(http?.entryPoints).toEqual(["web"]);
		expect(http?.rule).toBe("Host(`berth.example.com`)");
		expect(config.http.middlewares["wcws-https"]?.redirectScheme.scheme).toBe("https");
		const command = (singleTraefik.command ?? []).join(" ");
		expect(command).not.toContain("redirections");
	});

	it("lives under a name no route file of an app can have, in the directory the apps write to", () => {
		const lib = read("release/lib.sh");
		expect(lib).toContain("berth-control.yml");
		expect("berth-control.yml".startsWith(EXTERNAL_ROUTE_PREFIX)).toBe(false);
		expect(lib).toContain('"$(agent_data_dir)/traefik/dynamic"');
	});
});

describe("the two-server compose file", () => {
	it("is untouched by single-server mode: it keeps its entrypoint redirect, its own route file and its two published ports", () => {
		const command = baseTraefik.command ?? [];
		expect(command).toContain("--providers.file.directory=/etc/traefik/dynamic");
		expect(
			command.some((f) => f.startsWith("--entrypoints.web.http.redirections.entryPoint.to")),
		).toBe(true);
		expect(baseTraefik.volumes?.[0]).toBe(
			"./traefik/dynamic.yml:/etc/traefik/dynamic/dynamic.yml:ro",
		);
		expect(base.services["control-plane"]).not.toHaveProperty("container_name");
		expect(JSON.stringify(base)).not.toContain("single");
	});
});
