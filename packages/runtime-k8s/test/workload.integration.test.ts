import { Readable } from "node:stream";
import { LABELS, scopeName } from "@wcws/runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { K8sRuntime } from "../src/index";
import {
	adminApi,
	BUSYBOX,
	clusterAvailable,
	createRuntime,
	deleteScope,
	desiredWorkload,
	eventually,
	hooks,
	hostFor,
	newScope,
	suiteTitle,
} from "./helpers";

async function readAll(stream: Readable): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of stream) chunks.push(Buffer.from(c));
	return Buffer.concat(chunks).toString("utf8");
}

const TICKER = [
	"sh",
	"-c",
	// PID 1 ignores SIGTERM unless it traps it; trapping keeps pod shutdown fast.
	"trap 'exit 0' TERM; echo hello-from-wcws; i=0; while true; do i=$((i+1)); echo tick-$i; sleep 1 & wait $!; done",
];

describe.skipIf(!clusterAvailable)(suiteTitle("workload operations on kind"), () => {
	const scope = newScope();
	const ns = scopeName(scope);
	const api = adminApi();
	let rt: K8sRuntime;

	const busybox = (
		name: string,
		patch: { spec?: Record<string, unknown>; secrets?: Record<string, string> } = {},
	) =>
		desiredWorkload(scope, name, {
			image: BUSYBOX,
			secrets: patch.secrets,
			spec: {
				command: TICKER,
				ports: [],
				health: undefined,
				env: { PLAIN: "visible" },
				...patch.spec,
			},
		});

	beforeAll(async () => {
		rt = await createRuntime();
	});
	afterAll(async () => {
		await deleteScope(scope);
	});

	it("streams logs: tail, follow, multi-replica prefixes and abort", async () => {
		const d = busybox("logger", { spec: { replicas: 2 } });
		await rt.apply(d, hooks().hooks);

		let text = "";
		for await (const c of rt.logs(d, {
			tail: 50,
			follow: false,
			signal: new AbortController().signal,
		}))
			text += c.text;
		expect(text).toContain("hello-from-wcws");
		const pods = await api.list("Pod", { namespace: ns, labelSelector: `${LABELS.name}=logger` });
		expect(pods).toHaveLength(2);
		for (const p of pods) expect(text).toContain(`[${p.metadata?.name}] `);

		const single = busybox("logger1");
		await rt.apply(single, hooks().hooks);
		let tailed = "";
		for await (const c of rt.logs(single, {
			tail: 2,
			follow: false,
			signal: new AbortController().signal,
		}))
			tailed += c.text;
		expect(tailed.trim().split("\n").length).toBeLessThanOrEqual(2);
		expect(tailed).not.toContain("[");

		const abort = new AbortController();
		const seen: string[] = [];
		const started = Date.now();
		for await (const c of rt.logs(single, { tail: 0, follow: true, signal: abort.signal })) {
			seen.push(c.text.trim());
			if (seen.length >= 3) abort.abort();
		}
		expect(seen).toHaveLength(3);
		// tail 0 only returns lines written after the call started.
		for (const line of seen) expect(line).toMatch(/^tick-\d+$/);
		expect(Date.now() - started).toBeLessThan(30_000);

		const early = new AbortController();
		const iterator = rt
			.logs(single, { tail: 1, follow: true, signal: early.signal })
			[Symbol.asyncIterator]();
		await iterator.next();
		await iterator.return?.();
	});

	it("opens an interactive TTY session with input, output and resize", async () => {
		const d = busybox("tty");
		await rt.apply(d, hooks().hooks);
		const session = await rt.exec(d, ["sh"], { cols: 100, rows: 30 });
		let output = "";
		const reader = (async () => {
			for await (const c of session.output) output += c.text;
		})();
		session.write("echo $((6*7))\n");
		await eventually(async () => output.includes("42"), {
			what: "arithmetic output over the TTY",
			timeoutMs: 20_000,
		});
		session.write("stty size\n");
		await eventually(async () => /30 100/.test(output), {
			what: "initial terminal size",
			timeoutMs: 20_000,
		});
		session.resize(140, 50);
		session.write("stty size\n");
		await eventually(async () => /50 140/.test(output), {
			what: "resized terminal",
			timeoutMs: 20_000,
		});
		session.write("exit\n");
		await Promise.race([
			reader,
			eventually(async () => false, { what: "session end", timeoutMs: 15_000 }).catch(
				() => undefined,
			),
		]);
		session.close();
		await reader;
	});

	it("execStream: stdin as Buffer and as stream, env, exit codes and stderr", async () => {
		const d = busybox("runner");
		await rt.apply(d, hooks().hooks);

		const cat = await rt.execStream(d, ["cat"], {
			stdin: Buffer.from("hello stdin\nsecond line\n"),
		});
		expect(await readAll(cat.stdout)).toBe("hello stdin\nsecond line\n");
		expect((await cat.wait()).exitCode).toBe(0);

		const streamed = await rt.execStream(d, ["wc", "-c"], {
			stdin: Readable.from(["abc", "defg"]),
		});
		expect((await readAll(streamed.stdout)).trim()).toBe("7");

		const withEnv = await rt.execStream(d, ["sh", "-c", "echo $GREETING-$PLAIN"], {
			env: { GREETING: "hi" },
		});
		expect((await readAll(withEnv.stdout)).trim()).toBe("hi-visible");

		const failing = await rt.execStream(d, ["sh", "-c", "echo oops >&2; exit 3"]);
		await readAll(failing.stdout);
		const result = await failing.wait();
		expect(result.exitCode).toBe(3);
		expect(result.stderr.trim()).toBe("oops");

		const big = await rt.execStream(d, ["sh", "-c", "head -c 3000000 /dev/zero"]);
		expect((await readAll(big.stdout)).length).toBe(3_000_000);

		await expect(
			rt.execStream(d, ["sh", "-c", "true"], { env: { "bad key": "x" } }),
		).rejects.toThrow(/invalid environment variable/);
		const missing = await rt.execStream(d, ["/definitely-not-a-binary"]);
		await readAll(missing.stdout).catch(() => undefined);
		const outcome = await missing.wait().then(
			(r) => r.exitCode,
			(e: Error) => e.message,
		);
		expect(
			outcome === 126 ||
				outcome === 127 ||
				(typeof outcome === "string" && /executable file not found|no such file/i.test(outcome)),
		).toBe(true);
	});

	it("applies the security context at runtime: non-root, no capabilities, read-only root with scratch /tmp", async () => {
		const d = busybox("locked", {
			spec: {
				security: {
					profile: "restricted",
					runAsUser: 12345,
					runAsGroup: 23456,
					readOnlyRootFilesystem: true,
				},
			},
		});
		await rt.apply(d, hooks().hooks);
		const run = async (cmd: string) => {
			const s = await rt.execStream(d, ["sh", "-c", cmd]);
			const out = await readAll(s.stdout);
			const r = await s.wait();
			return { out: out.trim(), ...r };
		};
		expect((await run("id -u; id -g")).out).toBe("12345\n23456");
		expect((await run("grep CapEff /proc/self/status")).out).toMatch(/CapEff:\s+0+$/);
		expect((await run("grep NoNewPrivs /proc/self/status")).out).toMatch(/NoNewPrivs:\s+1/);
		expect((await run("touch /rootfile")).exitCode).not.toBe(0);
		expect((await run("touch /tmp/ok && echo written")).out).toBe("written");
		expect((await run("ls /var/run/secrets/kubernetes.io 2>&1")).out).toMatch(/No such file/);
	});

	it("delivers secrets through a Secret and envFrom, never inline in the pod spec", async () => {
		const d = busybox("secrets", {
			secrets: { DB_PASSWORD: "s3cr3t-value", API_TOKEN: "tok-123" },
		});
		await rt.apply(d, hooks().hooks);
		const secret = await api.get("Secret", "secrets-env", ns);
		expect(Buffer.from(secret?.data?.DB_PASSWORD ?? "", "base64").toString()).toBe("s3cr3t-value");
		const dep = await api.get("Deployment", "secrets", ns);
		expect(JSON.stringify(dep)).not.toContain("s3cr3t-value");
		expect(dep?.spec?.template.spec?.containers[0]?.envFrom).toEqual([
			{ secretRef: { name: "secrets-env" } },
		]);
		const s = await rt.execStream(d, ["sh", "-c", "echo $DB_PASSWORD/$API_TOKEN/$PLAIN"]);
		expect((await readAll(s.stdout)).trim()).toBe("s3cr3t-value/tok-123/visible");

		// Removing every secret removes the Secret object too.
		await rt.apply(busybox("secrets"), hooks().hooks);
		expect(await api.get("Secret", "secrets-env", ns)).toBeUndefined();
	});

	it("maps pod state to phases and messages", async () => {
		const d = busybox("phases");
		await rt.apply(d, hooks().hooks);
		const [running] = await rt.status([d]);
		expect(running).toMatchObject({
			workloadId: d.workloadId,
			phase: "running",
			readyReplicas: 1,
			desiredReplicas: 1,
		});
		expect(Date.parse(running?.updatedAt ?? "")).not.toBeNaN();

		const ghost = { ...d, workloadId: "svc_ghost", name: "ghost" };
		expect((await rt.status([ghost]))[0]).toMatchObject({
			phase: "stopped",
			message: "Not deployed",
		});
	});

	it("stop scales to zero and restart brings the workload back", async () => {
		const d = busybox("cycle", { spec: { replicas: 2 } });
		await rt.apply(d, hooks().hooks);
		await rt.stop(d);
		const stopped = await eventually(
			async () => {
				const [s] = await rt.status([d]);
				return s?.phase === "stopped" ? s : undefined;
			},
			{ what: "stopped status" },
		);
		expect(stopped.desiredReplicas).toBe(0);
		await eventually(
			async () =>
				(await api.list("Pod", { namespace: ns, labelSelector: `${LABELS.name}=cycle` })).length ===
				0,
			{ what: "pods gone", timeoutMs: 120_000 },
		);

		await rt.restart(d);
		const [back] = await rt.status([d]);
		expect(back).toMatchObject({ phase: "running", readyReplicas: 2, desiredReplicas: 2 });

		const before = (
			await api.list("Pod", { namespace: ns, labelSelector: `${LABELS.name}=cycle` })
		).map((p) => p.metadata?.uid);
		await rt.restart(d);
		// Pods being drained (preStop sleep) stay listed with a deletionTimestamp; restart replaces the live ones.
		const after = (await api.list("Pod", { namespace: ns, labelSelector: `${LABELS.name}=cycle` }))
			.filter((p) => !p.metadata?.deletionTimestamp)
			.map((p) => p.metadata?.uid);
		expect(after.filter((uid) => before.includes(uid))).toEqual([]);
		await expect(rt.restart({ ...d, name: "nothere", workloadId: "svc_nothere" })).rejects.toThrow(
			/not deployed/,
		);
	});

	it("keeps volume data across redeploys, retains it on remove and purges on request", async () => {
		const spec = { volumes: [{ name: "data", mountPath: "/data", sizeGiB: 1 }] };
		const v1 = busybox("stateful", { spec });
		const progress = hooks();
		await rt.apply(v1, progress.hooks);
		const write = await rt.execStream(v1, ["sh", "-c", "cat > /data/note.txt"], {
			stdin: Buffer.from("persisted"),
		});
		await readAll(write.stdout);
		expect((await write.wait()).exitCode).toBe(0);

		const dep = await api.get("Deployment", "stateful", ns);
		expect(dep?.spec?.template.spec?.securityContext?.fsGroup).toBe(10001);

		const v2 = busybox("stateful", { spec: { ...spec, strategy: { type: "bluegreen" } } });
		const progress2 = hooks();
		await rt.apply(v2, progress2.hooks);
		expect(progress2.log.join("\n")).toMatch(/same volume/);
		const read = await rt.execStream(v2, ["cat", "/data/note.txt"]);
		expect(await readAll(read.stdout)).toBe("persisted");
		expect(
			(
				await api.list("Deployment", { namespace: ns, labelSelector: `${LABELS.name}=stateful` })
			).map((x) => x.metadata?.name),
		).toEqual(["stateful"]);

		await rt.remove(v2, { purgeVolumes: false });
		expect(
			await api.list("PersistentVolumeClaim", {
				namespace: ns,
				labelSelector: `${LABELS.name}=stateful`,
			}),
		).toHaveLength(1);
		await rt.remove(v2, { purgeVolumes: true });
		await eventually(
			async () =>
				(
					await api.list("PersistentVolumeClaim", {
						namespace: ns,
						labelSelector: `${LABELS.name}=stateful`,
					})
				).length === 0,
			{ what: "PVC deleted" },
		);
	});

	it("remove deletes every object of the workload and leaves the environment namespace intact", async () => {
		// A real listener on the declared port: the default TCP readiness probe needs one.
		const d = desiredWorkload(scope, "goner", {
			secrets: { K: "v" },
			spec: { domains: [{ host: hostFor(scope, "goner"), port: 8080, https: true }] },
		});
		await rt.apply(d, hooks().hooks);
		await rt.remove(d, { purgeVolumes: false });
		const selector = `${LABELS.workloadId}=${d.workloadId}`;
		for (const kind of [
			"Deployment",
			"Service",
			"Secret",
			"ServiceAccount",
			"Ingress",
			"Middleware",
			"Pod",
		] as const) {
			expect(await api.list(kind, { namespace: ns, labelSelector: selector }), kind).toHaveLength(
				0,
			);
		}
		expect(await api.get("Namespace", ns)).toBeDefined();
		expect(await api.get("ResourceQuota", "wcws-quota", ns)).toBeDefined();
		// Removing something that is already gone is not an error.
		await rt.remove(d, { purgeVolumes: true });
		expect((await rt.status([d]))[0]?.phase).toBe("stopped");
	});

	it("reports per-workload CPU and memory from the metrics API", async () => {
		const d = busybox("measured");
		await rt.apply(d, hooks().hooks);
		const metric = await eventually(
			async () => (await rt.metrics()).find((m) => m.workloadId === d.workloadId),
			{ what: "metrics-server to report the pod", timeoutMs: 150_000, intervalMs: 5000 },
		);
		expect(metric.memoryMiB).toBeGreaterThan(0);
		expect(metric.cpuPercent).toBeGreaterThanOrEqual(0);
		expect(metric.netRxBytes).toBe(0);
	});
});
