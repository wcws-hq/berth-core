#!/usr/bin/env node
// End-to-end smoke test against a RUNNING stack (`pnpm stack:up` first).
//
//   node scripts/e2e.mjs                 Docker path
//   node scripts/e2e.mjs --k8s           also the Kubernetes path (needs `pnpm stack:up -- --k8s`)
//
// Uses the real API, the real agent, real Docker. On a fresh instance it performs first-run setup
// with the token in data/.setup-token. Otherwise supply E2E_EMAIL and E2E_PASSWORD.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.E2E_BASE ?? "http://127.0.0.1:4100";
const EDGE_PORT = Number(process.env.E2E_EDGE_PORT ?? 8088);
function kindHttpPort() {
	try {
		const out = execFileSync("docker", ["port", "wcws-dev-control-plane", "30080/tcp"], {
			encoding: "utf8",
		});
		return Number(out.trim().split("\n")[0]?.split(":").pop());
	} catch {
		return 8090;
	}
}
const K8S_PORT = Number(process.env.E2E_K8S_PORT ?? kindHttpPort());
const withK8s = process.argv.includes("--k8s");
const stamp = Date.now().toString(36);

let failures = 0;
const results = [];
function check(name, ok, detail = "") {
	results.push({ name, ok });
	if (!ok) failures++;
	console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail && !ok ? `\n        ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const jar = new Map();
function absorb(res) {
	for (const line of res.headers.getSetCookie?.() ?? []) {
		const [pair] = line.split(";");
		const eq = pair.indexOf("=");
		jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
	}
}
const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

async function http(path, init = {}) {
	const res = await fetch(`${BASE}${path}`, {
		...init,
		headers: {
			origin: BASE,
			cookie: cookie(),
			"content-type": "application/json",
			...init.headers,
		},
		redirect: "manual",
	});
	absorb(res);
	return res;
}

async function trpc(kind, path, input) {
	const res =
		kind === "query"
			? await http(
					`/api/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
				)
			: await http(`/api/trpc/${path}`, { method: "POST", body: JSON.stringify(input ?? {}) });
	const body = await res.json().catch(() => ({}));
	if (!res.ok) {
		const err = new Error(body?.error?.message ?? `HTTP ${res.status}`);
		err.status = res.status;
		err.code = body?.error?.data?.code;
		err.appCode = body?.error?.data?.appCode;
		throw err;
	}
	return body.result.data;
}
const q = (p, i) => trpc("query", p, i);
const m = (p, i) => trpc("mutation", p, i);

async function expectFail(name, fn, pred) {
	try {
		await fn();
		check(name, false, "expected the call to be rejected");
	} catch (e) {
		check(name, pred ? pred(e) : true, `got ${e.status} ${e.code} ${e.appCode} ${e.message}`);
	}
}

async function until(fn, { timeoutMs = 180_000, everyMs = 1500, what = "condition" } = {}) {
	const end = Date.now() + timeoutMs;
	let last;
	while (Date.now() < end) {
		try {
			const v = await fn();
			if (v) return v;
		} catch (e) {
			last = e;
		}
		await sleep(everyMs);
	}
	throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
}

async function get(host, port, path = "/") {
	const res = await fetch(`http://127.0.0.1:${port}${path}`, {
		headers: { host: `${host}:${port}` },
		signal: AbortSignal.timeout(5000),
	}).catch(() => null);
	return res ? { status: res.status, text: await res.text() } : { status: 0, text: "" };
}

async function authenticate() {
	const status = await q("setup.status");
	if (status.needsSetup) {
		const tokenFile = join(root, "data", ".setup-token");
		if (!existsSync(tokenFile)) throw new Error("fresh instance but data/.setup-token is missing");
		const email = `e2e-${stamp}@example.test`;
		const password = `E2e-${stamp}-Passw0rd!`;
		await m("setup.complete", {
			token: readFileSync(tokenFile, "utf8").trim(),
			name: "E2E Owner",
			email,
			password,
			organizationName: "E2E Org",
		});
		check("first-run setup completes and signs in", jar.size > 0);
		return;
	}
	const email = process.env.E2E_EMAIL;
	const password = process.env.E2E_PASSWORD;
	if (!email || !password)
		throw new Error("instance already set up: set E2E_EMAIL and E2E_PASSWORD");
	const res = await http("/api/auth/sign-in/email", {
		method: "POST",
		body: JSON.stringify({ email, password }),
	});
	if (!res.ok) throw new Error(`sign-in failed: HTTP ${res.status}`);
	check("sign-in", true);
}

function dockerInspectFor(serviceName) {
	const ids = execFileSync(
		"docker",
		["ps", "-q", "--filter", `label=wcws.io/name=${serviceName}`],
		{
			encoding: "utf8",
		},
	)
		.split("\n")
		.filter(Boolean);
	return ids.map(
		(id) => JSON.parse(execFileSync("docker", ["inspect", id], { encoding: "utf8" }))[0],
	);
}

async function runPath({ label, runtimeKind, port, domainSuffix }) {
	console.log(`\n== ${label}`);
	const nodes = (await q("node.list", { limit: 50 })).items.filter(
		(n) => n.status === "online" && (n.runtime ?? n.runtimeKind) === runtimeKind,
	);
	if (nodes.length === 0) {
		check(`${label}: an online ${runtimeKind} node exists`, false, "run `pnpm stack:up` first");
		return;
	}
	const node = nodes[0];
	check(`${label}: online ${runtimeKind} node found`, true);

	const prj = await m("project.create", { name: `E2E ${label} ${stamp}` });
	const env = await m("environment.create", { projectId: prj.id, name: "production" });
	const host = `e2e-${stamp}${domainSuffix}.localhost`;
	const name = `whoami-${runtimeKind === "docker" ? "d" : "k"}`;
	const spec = (extraEnv = {}) => ({
		source: { type: "image", image: "traefik/whoami:v1.12.0" },
		nodeId: node.id,
		ports: [{ container: 80 }],
		domains: [{ host, port: 80, https: false }],
		env: { E2E_REVISION: "1", ...extraEnv },
		health: { type: "tcp", port: 80 },
	});

	await expectFail(
		`${label}: policy rejects a docker.sock volume`,
		() =>
			m("service.create", {
				environmentId: env.id,
				name: "evil",
				spec: { ...spec(), volumes: [{ name: "sock", mountPath: "/var/run/docker.sock" }] },
			}),
		(e) =>
			e.status === 422 ||
			e.status === 400 ||
			/VOLUME_FORBIDDEN|POLICY|forbidden|not allowed/i.test(`${e.appCode} ${e.message}`),
	);

	const svc = await m("service.create", { environmentId: env.id, name, spec: spec() });
	check(`${label}: service created`, Boolean(svc.id));

	const first = await m("service.deploy", { id: svc.id });
	const depId = first.deploymentId ?? first.id;
	const done = await until(
		async () => {
			const d = await q("deployment.get", { id: depId });
			if (["failed", "cancelled", "rolled_back"].includes(d.status)) {
				const logs = await q("deployment.logs", { id: depId, limit: 50 }).catch(() => ({
					items: [],
				}));
				throw new Error(
					`deployment ${d.status}: ${(logs.items ?? [])
						.map((l) => l.line)
						.slice(-8)
						.join(" | ")}`,
				);
			}
			return d.status === "succeeded" ? d : null;
		},
		{ what: "first deployment to succeed", timeoutMs: 240_000 },
	).catch((e) => {
		check(`${label}: first deployment succeeds`, false, e.message);
		return null;
	});
	if (!done) return;
	check(`${label}: first deployment succeeds`, true);

	const served = await until(
		async () => {
			const r = await get(host, port);
			return r.status === 200 ? r : null;
		},
		{ what: `${host} to answer through the edge`, timeoutMs: 90_000 },
	).catch(() => null);
	check(
		`${label}: app reachable through the edge proxy`,
		Boolean(served) && /Hostname:/.test(served.text),
	);
	check(
		`${label}: unknown host does not reach the app`,
		(await get(`nope-${stamp}.localhost`, port)).status === 404,
	);

	if (runtimeKind === "docker") {
		const containers = dockerInspectFor(name);
		check(`${label}: container is running`, containers.length > 0);
		for (const c of containers) {
			const hc = c.HostConfig;
			check(`${label}: not privileged`, hc.Privileged === false);
			check(`${label}: all capabilities dropped`, (hc.CapDrop ?? []).includes("ALL"));
			check(
				`${label}: no-new-privileges`,
				(hc.SecurityOpt ?? []).some((s) => s.startsWith("no-new-privileges")),
			);
			check(`${label}: runs as non-root`, c.Config.User && !/^(0|root)(:|$)/.test(c.Config.User));
			check(
				`${label}: docker.sock is not mounted`,
				!JSON.stringify(c.Mounts).includes("docker.sock"),
			);
			check(`${label}: no host-path bind mounts`, !(hc.Binds ?? []).length);
		}
	}

	const second = await m("service.update", { id: svc.id, spec: spec({ E2E_REVISION: "2" }) });
	void second;
	const redeploy = await m("service.deploy", { id: svc.id });
	await until(
		async () =>
			(await q("deployment.get", { id: redeploy.deploymentId ?? redeploy.id })).status ===
			"succeeded",
		{
			what: "second deployment",
			timeoutMs: 240_000,
		},
	).then(
		() => check(`${label}: second revision deploys (rolling)`, true),
		(e) => check(`${label}: second revision deploys (rolling)`, false, e.message),
	);
	const revs = (await q("service.revisions", { serviceId: svc.id, limit: 20 })).items;
	check(`${label}: two immutable revisions recorded`, revs.length >= 2);

	if (revs.length >= 2) {
		const oldest = revs[revs.length - 1];
		const rb = await m("service.rollback", { id: svc.id, revisionId: oldest.id });
		await until(
			async () =>
				(await q("deployment.get", { id: rb.deploymentId ?? rb.id })).status === "succeeded",
			{
				what: "rollback",
				timeoutMs: 240_000,
			},
		).then(
			() => check(`${label}: rollback to first revision succeeds`, true),
			(e) => check(`${label}: rollback to first revision succeeds`, false, e.message),
		);
	}

	const verify = await m("audit.verifyChain", {});
	check(
		`${label}: audit chain verifies`,
		verify.ok === true || verify.valid === true || verify.intact === true,
		JSON.stringify(verify),
	);

	await m("service.remove", { id: svc.id, purgeVolumes: true });
	const gone = await until(async () => (await get(host, port)).status === 404, {
		what: "routing to be removed",
		timeoutMs: 60_000,
	}).then(
		() => true,
		() => false,
	);
	check(`${label}: removal tears down routing`, gone);
	if (runtimeKind === "docker")
		check(`${label}: removal deletes containers`, dockerInspectFor(name).length === 0);
}

try {
	const ready = await fetch(`${BASE}/readyz`)
		.then((r) => r.ok)
		.catch(() => false);
	if (!ready) throw new Error(`API not ready at ${BASE}; run pnpm stack:up`);
	check("API is ready", true);

	const anon = await fetch(
		`${BASE}/api/trpc/project.list?input=${encodeURIComponent(JSON.stringify({}))}`,
	);
	check("unauthenticated API call is rejected (401)", anon.status === 401);

	await authenticate();
	await runPath({ label: "docker", runtimeKind: "docker", port: EDGE_PORT, domainSuffix: "" });
	if (withK8s)
		await runPath({
			label: "kubernetes",
			runtimeKind: "kubernetes",
			port: K8S_PORT,
			domainSuffix: ".k8s",
		});
} catch (e) {
	check(`fatal: ${e.message}`, false);
}

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed`);
process.exit(failures === 0 ? 0 : 1);
