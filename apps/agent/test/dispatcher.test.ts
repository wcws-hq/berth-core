import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { generateSigningKeyPair } from "@wcws/crypto";
import { queryLogs } from "@wcws/logger";
import {
	AGENT_CAPABILITIES,
	type AgentCapability,
	MAX_FRAME_BYTES,
	ScanResultSchema,
} from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeExecSession, Feed, runningStatus } from "./helpers/fake-runtime";
import { deferred, type OpInput, ref, settle, waitUntil, workload } from "./helpers/fixtures";
import { Harness } from "./helpers/harness";

let h: Harness;

beforeEach(async () => {
	h = await Harness.create();
});

afterEach(async () => {
	await h.dispose();
});

function expectError(
	result: { ok: boolean } & Record<string, unknown>,
	code: string,
	message?: RegExp,
): void {
	expect(result.ok).toBe(false);
	const error = result.error as { code: string; message: string };
	expect(error.code).toBe(code);
	if (message) expect(error.message).toMatch(message);
}

function warnedWith(reason: string): boolean {
	return (
		queryLogs({ module: "agent.dispatcher", level: "warn", search: reason, limit: 500 }).length > 0
	);
}

describe("command verification", () => {
	const statusOp: OpInput = { kind: "workload.status", refs: [ref()] };

	it("executes a valid command exactly once and answers with a result", async () => {
		const result = await h.run(statusOp);
		expect(result).toMatchObject({ ok: true, data: [{ workloadId: "wl_web", phase: "running" }] });
		expect(h.runtime.callsTo("status")).toHaveLength(1);
	});

	it("drops a replayed command without executing or answering a second time", async () => {
		const command = h.sign(statusOp);
		h.dispatcher.handleFrame(Harness.frame(command));
		await h.result(command.id);
		h.dispatcher.handleFrame(Harness.frame(command));
		await settle();
		expect(h.runtime.callsTo("status")).toHaveLength(1);
		expect(h.transport.results).toHaveLength(1);
		expect(warnedWith("replay")).toBe(true);
	});

	it("drops a command whose op was changed after signing", async () => {
		const command = h.sign({ kind: "workload.apply", workload: workload("web") });
		const tampered = structuredClone(command);
		if (tampered.op.kind !== "workload.apply") throw new Error("unreachable");
		tampered.op.workload.image = "evil.example.com/miner:latest";
		h.dispatcher.handleFrame(Harness.frame(tampered));
		await settle();
		expect(h.runtime.calls).toHaveLength(0);
		expect(h.transport.sent).toHaveLength(0);
		expect(warnedWith("bad_signature")).toBe(true);
	});

	it("drops a command signed with a different key", async () => {
		const forged = h.sign(statusOp, { privateKeyPem: generateSigningKeyPair().privateKeyPem });
		h.dispatcher.handleFrame(Harness.frame(forged));
		await settle();
		expect(h.runtime.calls).toHaveLength(0);
		expect(h.transport.sent).toHaveLength(0);
	});

	it("drops an expired command", async () => {
		const command = h.sign(statusOp);
		h.clock.t += 120_000;
		h.dispatcher.handleFrame(Harness.frame(command));
		await settle();
		expect(h.runtime.calls).toHaveLength(0);
		expect(h.transport.sent).toHaveLength(0);
		expect(warnedWith("expired")).toBe(true);
	});

	it("drops a command issued in the future", async () => {
		h.dispatcher.handleFrame(Harness.frame(h.sign(statusOp, { now: h.clock.now() + 10 * 60_000 })));
		await settle();
		expect(h.runtime.calls).toHaveLength(0);
		expect(h.transport.sent).toHaveLength(0);
	});

	it("drops a command addressed to another agent", async () => {
		h.dispatcher.handleFrame(Harness.frame(h.sign(statusOp, { agentId: "nod_someoneelse" })));
		await settle();
		expect(h.runtime.calls).toHaveLength(0);
		expect(h.transport.sent).toHaveLength(0);
		expect(warnedWith("wrong_agent")).toBe(true);
	});

	it("drops an oversized frame", async () => {
		h.dispatcher.handleFrame(`{"type":"command","pad":"${"x".repeat(MAX_FRAME_BYTES)}"}`);
		await settle();
		expect(h.runtime.calls).toHaveLength(0);
		expect(h.transport.sent).toHaveLength(0);
	});

	it.each([
		["text that is not JSON", "not json at all"],
		["JSON that is not an object", "42"],
		["an unknown message type", JSON.stringify({ type: "hello-from-nowhere" })],
		["a command envelope without a command", JSON.stringify({ type: "command" })],
		[
			"a command with an unknown op",
			JSON.stringify({
				type: "command",
				command: {
					v: 1,
					id: "c",
					agentId: "nod_harness",
					issuedAt: 1,
					expiresAt: 2,
					nonce: "n".repeat(20),
					sig: "s",
					op: { kind: "rm.rf" },
				},
			}),
		],
		["a stream.input without data", JSON.stringify({ type: "stream.input", streamId: "s1" })],
	])("drops %s", async (_name, frame) => {
		h.dispatcher.handleFrame(frame);
		await settle();
		expect(h.runtime.calls).toHaveLength(0);
		expect(h.transport.sent).toHaveLength(0);
	});

	it("rejects a command with a missing signature as malformed", async () => {
		const { sig: _sig, ...unsigned } = h.sign(statusOp);
		h.dispatcher.handleFrame(Harness.frame(unsigned));
		await settle();
		expect(h.runtime.calls).toHaveLength(0);
	});
});

describe("capability gate", () => {
	const gated: Array<[string, AgentCapability, OpInput]> = [
		[
			"node.prepare",
			"ingress",
			{ kind: "node.prepare", ingress: { httpPort: 8088, httpsPort: 8443 } },
		],
		["workload.apply", "deploy", { kind: "workload.apply", workload: workload() }],
		[
			"workload.release",
			"deploy",
			{
				kind: "workload.release",
				releaseId: "rel_1",
				workload: workload(),
				command: ["true"],
				timeoutSec: 30,
			},
		],
		["workload.restart", "deploy", { kind: "workload.restart", ref: ref() }],
		[
			"workload.canary.setWeight",
			"deploy",
			{ kind: "workload.canary.setWeight", ref: ref(), percent: 5 },
		],
		["workload.canary.promote", "deploy", { kind: "workload.canary.promote", ref: ref() }],
		["workload.canary.abort", "deploy", { kind: "workload.canary.abort", ref: ref() }],
		["stream.exec", "exec", { kind: "stream.exec", streamId: "s1", ref: ref(), command: ["sh"] }],
		[
			"build.run",
			"build",
			{
				kind: "build.run",
				buildId: "b1",
				repoUrl: "https://git.example.com/a/b.git",
				ref: "main",
				build: { type: "dockerfile" },
				imageRef: "localhost:5001/a:1",
			},
		],
		["image.scan", "scan", { kind: "image.scan", image: "localhost:5001/a:1" }],
		["image.check", "imageCheck", { kind: "image.check", image: "postgres:17.12" }],
		[
			"image.vulnScan",
			"imageScan",
			{ kind: "image.vulnScan", image: "postgres:17.12", ref: ref("db") },
		],
		[
			"backup.run",
			"backup",
			{
				kind: "backup.run",
				backupRunId: "brn_1",
				ref: ref("db"),
				db: { engine: "postgres", databaseName: "app", username: "app", password: "pw" },
				destination: { type: "local", path: "nightly" },
				ageRecipient: "age1xxx",
			},
		],
		[
			"backup.delete",
			"backup",
			{
				kind: "backup.delete",
				destination: { type: "local", path: "nightly" },
				objectKey: "acme-co/old.age",
			},
		],
		[
			"backup.probe",
			"backup",
			{ kind: "backup.probe", destination: { type: "local", path: "nightly" } },
		],
	];

	it.each(gated)("refuses %s without the %s capability", async (_name, capability, op) => {
		const restricted = await Harness.create({
			capabilities: AGENT_CAPABILITIES.filter((c) => c !== capability),
		});
		try {
			const result = await restricted.run(op);
			expectError(result, "FORBIDDEN", new RegExp(capability));
			expect(restricted.runtime.calls).toHaveLength(0);
			expect(restricted.builder.builds).toHaveLength(0);
		} finally {
			await restricted.dispose();
		}
	});

	it("lets ops that need no capability through even on a bare agent", async () => {
		const bare = await Harness.create({ capabilities: [] });
		try {
			expect(await bare.run({ kind: "node.inspect" })).toMatchObject({
				ok: true,
				data: { hostname: "fake-node" },
			});
			expect(await bare.run({ kind: "stream.close", streamId: "nothing" })).toMatchObject({
				ok: true,
				data: { closed: false },
			});
		} finally {
			await bare.dispose();
		}
	});
});

describe("node operations", () => {
	it("node.inspect returns NodeInfo", async () => {
		expect(await h.run({ kind: "node.inspect" })).toMatchObject({
			ok: true,
			data: { hostname: "fake-node", arch: "arm64", runtimeVersion: "fake-1.0" },
		});
	});

	it("node.prepare calls runtime.prepare with the ingress options", async () => {
		const result = await h.run({
			kind: "node.prepare",
			ingress: { httpPort: 8088, httpsPort: 8443, acmeEmail: "ops@example.com" },
		});
		expect(result.ok).toBe(true);
		expect(h.runtime.callsTo("prepare")[0]?.args[0]).toEqual({
			httpPort: 8088,
			httpsPort: 8443,
			acmeEmail: "ops@example.com",
		});
	});

	it("maps runtime failures to a RUNTIME_ERROR result with credentials scrubbed", async () => {
		h.runtime.infoImpl = async () => {
			throw new Error("request failed: Authorization Bearer abcdefghijklmnop1234 refused");
		};
		const result = await h.run({ kind: "node.inspect" });
		expectError(result, "RUNTIME_ERROR", /request failed/);
		expect(JSON.stringify(result)).not.toContain("abcdefghijklmnop1234");
	});
});

describe("workload.apply", () => {
	it("applies, streams status events, tracks the workload and returns the final status", async () => {
		h.runtime.applyImpl = async (d, hooks) => {
			hooks.onProgress("pulling registry.example.com/shop/web:1.4.2");
			return runningStatus(d.workloadId, d.revisionId);
		};
		const result = await h.run({ kind: "workload.apply", workload: workload() });

		expect(result).toMatchObject({ ok: true, data: { workloadId: "wl_web", phase: "running" } });
		const phases = h.transport
			.events("workload.status")
			.map((e) => [e.status.phase, e.status.message]);
		expect(phases).toEqual([
			["pending", "Apply started."],
			["starting", "pulling registry.example.com/shop/web:1.4.2"],
			["running", undefined],
		]);
		expect(h.registry.list().map((r) => r.workloadId)).toEqual(["wl_web"]);
	});

	it("passes the abort signal to the runtime and cancels on shutdown", async () => {
		const started = deferred();
		h.runtime.applyImpl = (_d, hooks) =>
			new Promise((_resolve, reject) => {
				started.resolve();
				hooks.signal.addEventListener("abort", () =>
					reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
				);
			});
		const command = h.send({ kind: "workload.apply", workload: workload() });
		await started.promise;
		h.shutdown.abort();
		expectError(await h.result(command.id), "INTERNAL", /cancelled/);
	});

	it("rejects a policy violation locally and never reaches the runtime", async () => {
		const bad = workload("web", {
			spec: {
				volumes: [{ name: "proc", mountPath: "/proc/sys" }],
				env: { LD_PRELOAD: "/tmp/x.so" },
			},
		});
		const result = await h.run({ kind: "workload.apply", workload: bad });
		expectError(result, "POLICY_VIOLATION", /VOLUME_FORBIDDEN_PATH/);
		expect(JSON.stringify(result)).toContain("ENV_FORBIDDEN_KEY");
		expect(h.runtime.callsTo("apply")).toHaveLength(0);
		expect(h.registry.list()).toHaveLength(0);
	});

	describe("published ports and certificates", () => {
		const publishing = (hostPort: number) =>
			workload("web", { spec: { ports: [{ container: 8080, publish: { hostPort } }] } });
		const policyOn = {
			allowPublishedPorts: true,
			allowAllInterfaces: false,
			allowPrivilegedPorts: false,
		};

		it("refuses a published port when the delivered policy has publishing off", async () => {
			const result = await h.run({ kind: "workload.apply", workload: publishing(18080) });
			expectError(result, "POLICY_VIOLATION", /PUBLISH_DISABLED/);
			expect(h.runtime.callsTo("apply")).toHaveLength(0);
			expect(h.registry.list()).toHaveLength(0);
		});

		it("refuses a reserved host port even when publishing is allowed", async () => {
			const result = await h.run({
				kind: "workload.apply",
				workload: { ...publishing(4443), publishPolicy: policyOn },
			});
			expectError(result, "POLICY_VIOLATION", /PUBLISH_PORT_RESERVED/);
			expect(h.runtime.callsTo("apply")).toHaveLength(0);
		});

		it("passes an allowed published port on to the runtime", async () => {
			const result = await h.run({
				kind: "workload.apply",
				workload: { ...publishing(18080), publishPolicy: policyOn },
			});
			expect(result.ok).toBe(true);
			expect(h.runtime.callsTo("apply")).toHaveLength(1);
		});

		it("refuses a certificate that no domain uses and a domain whose certificate is missing", async () => {
			const unused = {
				...workload("web"),
				certificates: [
					{
						id: "c1",
						certificatePem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
						privateKeyPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
					},
				],
			};
			const result = await h.run({ kind: "workload.apply", workload: unused });
			expectError(result, "POLICY_VIOLATION", /CERTIFICATE_UNUSED/);
			expect(JSON.stringify(result)).not.toContain("PRIVATE KEY");
			const missing = workload("web", {
				spec: { domains: [{ host: "app.example.com", port: 8080, certificateId: "c1" }] },
			});
			expectError(
				await h.run({ kind: "workload.apply", workload: missing }),
				"POLICY_VIOLATION",
				/CERTIFICATE_NOT_DELIVERED/,
			);
			expect(h.runtime.callsTo("apply")).toHaveLength(0);
		});
	});

	it("enforces the agent's local registry allowlist", async () => {
		const strict = await Harness.create({
			policy: { allowedRegistries: ["registry.example.com"] },
		});
		try {
			const result = await strict.run({
				kind: "workload.apply",
				workload: workload("web", { image: "docker.io/library/nginx:1.27" }),
			});
			expectError(result, "POLICY_VIOLATION", /IMAGE_REGISTRY_DENIED/);
			expect(strict.runtime.callsTo("apply")).toHaveLength(0);
		} finally {
			await strict.dispose();
		}
	});

	it("refuses pull credentials for a registry other than the image's", async () => {
		const base = workload("web", { image: "attacker.example.net/x:1" });
		const result = await h.run({
			kind: "workload.apply",
			workload: {
				...base,
				pullAuth: { server: "registry.example.com", username: "u", password: "p" },
			},
		});
		expectError(result, "POLICY_VIOLATION", /different registry/);
		expect(h.runtime.callsTo("apply")).toHaveLength(0);
		const scan = await h.run({
			kind: "image.scan",
			image: "attacker.example.net/x:1",
			pullAuth: { server: "registry.example.com", username: "u", password: "p" },
		});
		expectError(scan, "POLICY_VIOLATION", /different registry/);
	});

	it("accepts pull credentials for the image's own registry, Docker Hub aliases included", async () => {
		const base = workload("web", { image: "nginx:1.27" });
		const result = await h.run({
			kind: "workload.apply",
			workload: {
				...base,
				pullAuth: { server: "registry-1.docker.io", username: "u", password: "p" },
			},
		});
		expect(result.ok).toBe(true);
	});

	it("allows the baseline profile by default only for workloads whose namespace enforces baseline", async () => {
		const local = await Harness.create({ policy: {} });
		try {
			const w = workload("web", { spec: { security: { profile: "baseline" } } });
			expectError(
				await local.run({ kind: "workload.apply", workload: w }),
				"POLICY_VIOLATION",
				/PROFILE_BASELINE_DENIED/,
			);
			const ok = await local.run({
				kind: "workload.apply",
				workload: { ...w, podSecurityEnforce: "baseline" },
			});
			expect(ok.ok).toBe(true);
		} finally {
			await local.dispose();
		}
	});

	it("lets warnings through", async () => {
		const warned = workload("web", {
			image: "registry.example.com/shop/web:latest",
			spec: { env: { API_TOKEN: "x" } },
		});
		expect((await h.run({ kind: "workload.apply", workload: warned })).ok).toBe(true);
	});

	it("reports a failed rollout as an error result", async () => {
		h.runtime.applyImpl = async () => {
			throw new Error("health check failed; rolled back to rev_web_0");
		};
		expectError(
			await h.run({ kind: "workload.apply", workload: workload() }),
			"RUNTIME_ERROR",
			/rolled back/,
		);
	});
});

describe("other workload operations", () => {
	it("remove forgets the workload and passes purgeVolumes", async () => {
		await h.run({ kind: "workload.apply", workload: workload() });
		expect((await h.run({ kind: "workload.remove", ref: ref(), purgeVolumes: true })).ok).toBe(
			true,
		);
		expect(h.runtime.callsTo("remove")[0]?.args[1]).toEqual({ purgeVolumes: true });
		expect(h.registry.list()).toHaveLength(0);
	});

	it("restart and stop reach the runtime", async () => {
		expect((await h.run({ kind: "workload.restart", ref: ref() })).ok).toBe(true);
		expect((await h.run({ kind: "workload.stop", ref: ref() })).ok).toBe(true);
		expect(h.runtime.callsTo("restart")).toHaveLength(1);
		expect(h.runtime.callsTo("stop")).toHaveLength(1);
	});

	it("canary operations reach the runtime with the weight and the workload, and answer with its status", async () => {
		const weight = await h.run({ kind: "workload.canary.setWeight", ref: ref(), percent: 25 });
		expect(weight.ok).toBe(true);
		expect(h.runtime.callsTo("canarySetWeight")[0]?.args).toEqual([ref(), 25]);
		expect((await h.run({ kind: "workload.canary.promote", ref: ref() })).ok).toBe(true);
		expect((await h.run({ kind: "workload.canary.abort", ref: ref() })).ok).toBe(true);
		expect(h.runtime.callsTo("canaryPromote")).toHaveLength(1);
		expect(h.runtime.callsTo("canaryAbort")).toHaveLength(1);
	});

	it("workload.scale reaches the runtime, tracks the workload and reports the new status", async () => {
		const result = await h.run({ kind: "workload.scale", ref: ref(), replicas: 3 });
		expect(result.ok).toBe(true);
		expect(h.runtime.callsTo("scale")[0]?.args).toEqual([ref(), 3]);
		expect(result.ok ? result.data : undefined).toMatchObject({
			desiredReplicas: 3,
			readyReplicas: 3,
		});
		expect(h.registry.list()).toHaveLength(1);
	});

	it("workload.scale surfaces a runtime refusal as an error result", async () => {
		h.runtime.scaleImpl = async () => {
			throw new Error("not deployed to sleep");
		};
		expect((await h.run({ kind: "workload.scale", ref: ref(), replicas: 0 })).ok).toBe(false);
	});

	it("refuses a canary weight of 100 or more at the protocol, so promotion is its own operation", async () => {
		expect(() => h.sign({ kind: "workload.canary.setWeight", ref: ref(), percent: 100 })).toThrow();
	});

	it("status is answered while an apply of the same workload is still running", async () => {
		const release = deferred();
		h.runtime.applyImpl = async (d) => {
			await release.promise;
			return runningStatus(d.workloadId);
		};
		const apply = h.send({ kind: "workload.apply", workload: workload() });
		await waitUntil(() => h.runtime.callsTo("apply").length === 1, "apply to start");
		expect((await h.run({ kind: "workload.status", refs: [ref()] })).ok).toBe(true);
		release.resolve();
		await h.result(apply.id);
	});
});

describe("backup object operations", () => {
	const destination = { type: "local", path: "nightly" } as const;

	it("probe proves the destination works and leaves no object behind", async () => {
		const result = await h.run({ kind: "backup.probe", destination });
		expect(result).toMatchObject({ ok: true, data: { latencyMs: expect.any(Number) } });
		expect(await readdir(join(h.dataDir, "backups", "nightly"))).toEqual([]);
	});

	it("delete reports a missing object as already gone and needs no runtime", async () => {
		const result = await h.run({
			kind: "backup.delete",
			destination,
			objectKey: "acme-co/none.age",
		});
		expect(result).toMatchObject({ ok: true, data: { removed: false } });
		expect(h.runtime.calls).toHaveLength(0);
	});

	it("delete refuses unsafe keys and files that are not encrypted backups", async () => {
		for (const objectKey of ["../escape.age", "/etc/passwd.age", "notes.txt"]) {
			expectError(await h.run({ kind: "backup.delete", destination, objectKey }), "BAD_REQUEST");
		}
	});
});

describe("scheduling", () => {
	function blockingApply(): {
		started: string[];
		finished: string[];
		release: Map<string, () => void>;
	} {
		const started: string[] = [];
		const finished: string[] = [];
		const release = new Map<string, () => void>();
		h.runtime.applyImpl = async (d) => {
			started.push(d.revisionId);
			const gate = deferred();
			release.set(d.revisionId, gate.resolve);
			await gate.promise;
			finished.push(d.revisionId);
			return runningStatus(d.workloadId, d.revisionId);
		};
		return { started, finished, release };
	}

	const applyOf = (name: string, rev: string, workloadId?: string): OpInput => ({
		kind: "workload.apply",
		workload: { ...workload(name, { workloadId }), revisionId: rev },
	});

	it("serialises operations on one workload in arrival order", async () => {
		const { started, finished, release } = blockingApply();
		const first = h.send(applyOf("web", "r1", "wl_same"));
		const second = h.send(applyOf("web", "r2", "wl_same"));
		const restart = h.send({ kind: "workload.restart", ref: ref("web", "wl_same") });

		await waitUntil(() => started.length === 1, "first apply");
		await settle(80);
		expect(started).toEqual(["r1"]);
		expect(h.runtime.callsTo("restart")).toHaveLength(0);

		release.get("r1")?.();
		await waitUntil(() => started.length === 2, "second apply");
		expect(finished).toEqual(["r1"]);
		expect(h.runtime.callsTo("restart")).toHaveLength(0);

		release.get("r2")?.();
		await h.result(restart.id);
		expect(finished).toEqual(["r1", "r2"]);
		await Promise.all([h.result(first.id), h.result(second.id)]);
	});

	it("runs different workloads in parallel", async () => {
		const { started, release } = blockingApply();
		const a = h.send(applyOf("a", "ra", "wl_a"));
		const b = h.send(applyOf("b", "rb", "wl_b"));
		await waitUntil(() => started.length === 2, "both applies to start");
		release.get("ra")?.();
		release.get("rb")?.();
		await Promise.all([h.result(a.id), h.result(b.id)]);
	});

	it("keeps going after an operation on a workload fails", async () => {
		let n = 0;
		h.runtime.applyImpl = async (d) => {
			if (n++ === 0) throw new Error("boom");
			return runningStatus(d.workloadId);
		};
		const [first, second] = await Promise.all([
			h.run(applyOf("web", "r1", "wl_same")),
			h.run(applyOf("web", "r2", "wl_same")),
		]);
		expect(first.ok).toBe(false);
		expect(second.ok).toBe(true);
	});

	it("caps how many heavy operations run at once", async () => {
		const capped = await Harness.create({ limits: { maxConcurrent: 2 } });
		try {
			const started: string[] = [];
			const release = new Map<string, () => void>();
			capped.runtime.applyImpl = async (d) => {
				started.push(d.workloadId);
				const gate = deferred();
				release.set(d.workloadId, gate.resolve);
				await gate.promise;
				return runningStatus(d.workloadId);
			};
			const ids = ["w1", "w2", "w3", "w4"].map((id) => capped.send(applyOf(id, `r_${id}`, id)).id);
			await waitUntil(() => started.length === 2, "two applies");
			await settle(80);
			expect(started).toHaveLength(2);

			release.get("w1")?.();
			await waitUntil(() => started.length === 3, "third apply after a slot frees");
			expect(started).toHaveLength(3);
			for (const id of ["w2", "w3", "w4"]) {
				await waitUntil(() => release.has(id), `${id} to start`);
				release.get(id)?.();
			}
			await Promise.all(ids.map((id) => capped.result(id)));
		} finally {
			await capped.dispose();
		}
	});

	it("refuses new work beyond the pending cap", async () => {
		const small = await Harness.create({ limits: { maxPending: 2, maxConcurrent: 1 } });
		try {
			const gate = deferred();
			small.runtime.applyImpl = async (d) => {
				await gate.promise;
				return runningStatus(d.workloadId);
			};
			const first = small.send(applyOf("a", "r1", "wl_a"));
			const second = small.send(applyOf("b", "r2", "wl_b"));
			const third = small.send(applyOf("c", "r3", "wl_c"));
			expectError(await small.result(third.id), "RATE_LIMITED");
			gate.resolve();
			expect((await small.result(first.id)).ok).toBe(true);
			expect((await small.result(second.id)).ok).toBe(true);
		} finally {
			await small.dispose();
		}
	});

	it("times a stuck operation out", async () => {
		const impatient = await Harness.create({ limits: { opTimeoutMs: { "workload.stop": 60 } } });
		try {
			impatient.runtime.stop = () => new Promise(() => undefined);
			expectError(await impatient.run({ kind: "workload.stop", ref: ref() }), "AGENT_TIMEOUT");
		} finally {
			await impatient.dispose();
		}
	});
});

describe("streams", () => {
	const logsOp = (
		streamId: string,
		extra: Partial<{
			follow: boolean;
			tail: number;
			containerId: string;
			since: number;
			timestamps: boolean;
		}> = {},
	): OpInput => ({
		kind: "stream.logs",
		streamId,
		ref: ref(),
		...extra,
	});

	it("passes the container, start time and timestamp request on, and nothing the caller left out", async () => {
		h.runtime.logsImpl = () => new Feed<{ channel: "stdout" | "stderr"; text: string }>();
		await h.run(logsOp("s-plain", { tail: 10 }));
		expect(h.runtime.callsTo("logs").at(-1)?.args[1]).toEqual({ tail: 10, follow: true });
		await h.run(
			logsOp("s-full", { tail: 10, containerId: "abc123", since: 1_700_000_000, timestamps: true }),
		);
		expect(h.runtime.callsTo("logs").at(-1)?.args[1]).toEqual({
			tail: 10,
			follow: true,
			containerId: "abc123",
			since: 1_700_000_000,
			timestamps: true,
		});
	});

	it("lists the containers of a workload", async () => {
		const container = {
			id: "a".repeat(64),
			name: "web-1",
			state: "running",
			status: "Up 4 days",
			createdAt: "2026-11-12T10:00:00.000Z",
			replica: 0,
			group: "current" as const,
		};
		h.runtime.containersImpl = async () => [container];
		const result = await h.run({ kind: "workload.containers", ref: ref() });
		expect(result).toMatchObject({ ok: true, data: { containers: [container] } });
		expect(h.runtime.callsTo("containers")).toHaveLength(1);
	});

	it("streams log chunks with increasing sequence numbers and ends cleanly", async () => {
		const feed = new Feed<{ channel: "stdout" | "stderr"; text: string }>();
		h.runtime.logsImpl = () => feed;
		const command = h.send(logsOp("s1", { tail: 50, follow: false }));
		expect(await h.result(command.id)).toMatchObject({ ok: true, data: { streamId: "s1" } });
		expect(h.runtime.callsTo("logs")[0]?.args[1]).toEqual({ tail: 50, follow: false });

		feed.push({ channel: "stdout", text: "hello\n" });
		feed.push({ channel: "stderr", text: "warn\n" });
		feed.end();
		await waitUntil(() => h.transport.events("stream.end").length === 1, "stream.end");

		expect(
			h.transport.events("stream.data").map((e) => [e.streamId, e.seq, e.channel, e.data]),
		).toEqual([
			["s1", 0, "stdout", "hello\n"],
			["s1", 1, "stderr", "warn\n"],
		]);
		expect(h.transport.events("stream.end")[0]).toMatchObject({
			streamId: "s1",
			reason: "completed",
		});
		expect(h.dispatcher.openStreams).toBe(0);
	});

	it("sends the ack before any stream data", async () => {
		const feed = new Feed<{ channel: "stdout" | "stderr"; text: string }>();
		feed.push({ channel: "stdout", text: "ready\n" });
		h.runtime.logsImpl = () => feed;
		const command = h.send(logsOp("s1"));
		await waitUntil(() => h.transport.events("stream.data").length === 1, "stream data");
		const order = h.transport.sent.map((m) =>
			m.type === "result" ? `result:${m.commandId}` : m.type === "event" ? m.event : m.type,
		);
		expect(order.indexOf(`result:${command.id}`)).toBeLessThan(order.indexOf("stream.data"));
	});

	it("closes a log stream on stream.close and aborts the source", async () => {
		let signal: AbortSignal | undefined;
		h.runtime.logsImpl = (_ref, opts) => {
			signal = opts.signal;
			return new Feed();
		};
		await h.run(logsOp("s1"));
		const closed = await h.run({ kind: "stream.close", streamId: "s1" });
		expect(closed).toMatchObject({ ok: true, data: { closed: true } });
		await waitUntil(() => h.transport.events("stream.end").length === 1, "stream.end");
		expect(h.transport.events("stream.end")[0]?.reason).toBe("closed by the control plane");
		expect(signal?.aborted).toBe(true);
		expect(h.dispatcher.openStreams).toBe(0);
	});

	it("ends the stream with an error reason when the source fails", async () => {
		h.runtime.logsImpl = () =>
			(async function* () {
				yield { channel: "stdout" as const, text: "partial\n" };
				throw new Error("container vanished");
			})();
		await h.run(logsOp("s1"));
		await waitUntil(() => h.transport.events("stream.end").length === 1, "stream.end");
		expect(h.transport.events("stream.end")[0]?.reason).toBe("error");
	});

	it("refuses a duplicate stream id and enforces the global stream cap", async () => {
		const tight = await Harness.create({
			limits: { streams: { maxStreams: 2, idleTimeoutMs: 60_000, maxBytes: 1e9 } },
		});
		try {
			expect((await tight.run(logsOp("s1"))).ok).toBe(true);
			expectError(await tight.run(logsOp("s1")), "CONFLICT");
			expect((await tight.run(logsOp("s2"))).ok).toBe(true);
			expectError(await tight.run(logsOp("s3")), "RATE_LIMITED");
			expect(tight.dispatcher.openStreams).toBe(2);
			await tight.run({ kind: "stream.close", streamId: "s1" });
			expect((await tight.run(logsOp("s3"))).ok).toBe(true);
		} finally {
			await tight.dispose();
		}
	});

	it("closes a stream that has been idle too long", async () => {
		const quick = await Harness.create({
			limits: { streams: { maxStreams: 4, idleTimeoutMs: 60, maxBytes: 1e9 } },
		});
		try {
			await quick.run(logsOp("s1"));
			await waitUntil(() => quick.transport.events("stream.end").length === 1, "idle close");
			expect(quick.transport.events("stream.end")[0]?.reason).toBe("idle timeout");
			expect(quick.dispatcher.openStreams).toBe(0);
		} finally {
			await quick.dispose();
		}
	});

	it("ends a stream that exceeds its byte budget", async () => {
		const small = await Harness.create({
			limits: { streams: { maxStreams: 4, idleTimeoutMs: 60_000, maxBytes: 10 } },
		});
		try {
			const feed = new Feed<{ channel: "stdout" | "stderr"; text: string }>();
			small.runtime.logsImpl = () => feed;
			await small.run(logsOp("s1"));
			feed.push({ channel: "stdout", text: "0123456789ABCDEF" });
			await waitUntil(() => small.transport.events("stream.end").length === 1, "byte limit");
			expect(small.transport.events("stream.end")[0]?.reason).toBe("byte limit reached");
		} finally {
			await small.dispose();
		}
	});

	it("drops the connection's streams when the link goes down", async () => {
		await h.run(logsOp("s1"));
		h.transport.goOffline();
		h.dispatcher.onLinkDown();
		expect(h.dispatcher.openStreams).toBe(0);
	});

	describe("exec", () => {
		const execOp: OpInput = {
			kind: "stream.exec",
			streamId: "x1",
			ref: ref(),
			command: ["psql", "-U", "app"],
			cols: 100,
			rows: 30,
		};

		it("pipes output out and input, resize and close in", async () => {
			const session = new FakeExecSession();
			h.runtime.execImpl = async () => session;
			expect((await h.run(execOp)).ok).toBe(true);

			session.feed.push({ channel: "stdout", text: "app=# " });
			await waitUntil(() => h.transport.events("stream.data").length === 1, "exec output");

			h.dispatcher.handleFrame(
				JSON.stringify({ type: "stream.input", streamId: "x1", data: "select 1;\n" }),
			);
			h.dispatcher.handleFrame(
				JSON.stringify({ type: "stream.resize", streamId: "x1", cols: 200, rows: 50 }),
			);
			h.dispatcher.handleFrame(
				JSON.stringify({ type: "stream.resize", streamId: "x1", cols: 5000, rows: 1 }),
			);
			expect(session.writes).toEqual(["select 1;\n"]);
			expect(session.resizes).toEqual([
				[200, 50],
				[500, 5],
			]);
			expect(h.runtime.callsTo("exec")[0]?.args.slice(1)).toEqual([
				["psql", "-U", "app"],
				{ cols: 100, rows: 30 },
			]);

			await h.run({ kind: "stream.close", streamId: "x1" });
			expect(session.closed).toBe(true);
			await waitUntil(() => h.transport.events("stream.end").length === 1, "exec end");
		});

		it("ends when the remote process exits", async () => {
			const session = new FakeExecSession();
			h.runtime.execImpl = async () => session;
			await h.run(execOp);
			session.feed.push({ channel: "stdout", text: "bye\n" });
			session.feed.end();
			await waitUntil(() => h.transport.events("stream.end").length === 1, "exec end");
			expect(h.transport.events("stream.end")[0]?.reason).toBe("completed");
			expect(h.dispatcher.openStreams).toBe(0);
		});

		it("reports a session that cannot be opened and frees the slot", async () => {
			h.runtime.execImpl = async () => {
				throw new Error("container is not running");
			};
			expectError(await h.run(execOp), "RUNTIME_ERROR", /not running/);
			expect(h.dispatcher.openStreams).toBe(0);
			h.runtime.execImpl = async () => new FakeExecSession();
			expect((await h.run(execOp)).ok).toBe(true);
		});

		it("ignores input for streams that do not exist or are not interactive", async () => {
			await h.run(logsOp("l1"));
			h.dispatcher.handleFrame(
				JSON.stringify({ type: "stream.input", streamId: "missing", data: "x" }),
			);
			h.dispatcher.handleFrame(JSON.stringify({ type: "stream.input", streamId: "l1", data: "x" }));
			h.dispatcher.handleFrame(
				JSON.stringify({ type: "stream.resize", streamId: "missing", cols: 80, rows: 24 }),
			);
			await settle(20);
			expect(h.dispatcher.openStreams).toBe(1);
		});

		it("rejects oversized input frames", async () => {
			const session = new FakeExecSession();
			h.runtime.execImpl = async () => session;
			await h.run(execOp);
			h.dispatcher.handleFrame(
				JSON.stringify({ type: "stream.input", streamId: "x1", data: "a".repeat(64 * 1024 + 1) }),
			);
			expect(session.writes).toEqual([]);
		});
	});
});

describe("builds and scans", () => {
	const buildOp: OpInput = {
		kind: "build.run",
		buildId: "bld_1",
		repoUrl: "https://git.example.com/acme/shop.git",
		ref: "main",
		build: { type: "dockerfile" },
		imageRef: "localhost:5001/acme/shop:abc123",
	};

	it("streams build logs and returns the digest", async () => {
		const result = await h.run(buildOp);
		expect(result).toMatchObject({
			ok: true,
			data: {
				imageRef: "localhost:5001/acme/shop:abc123",
				digest: `sha256:${"a".repeat(64)}`,
				sizeBytes: 12345,
			},
		});
		expect(h.transport.events("build.log").map((e) => [e.buildId, e.line])).toEqual([
			["bld_1", "Step 1/2 : FROM node:22-alpine"],
			["bld_1", "pushing localhost:5001/acme/shop:abc123"],
		]);
		expect(h.transport.events("build.log")[0]?.ts).toBe(h.clock.now());
	});

	it("scrubs credentials and truncates long lines in build logs", async () => {
		h.builder.runBuildImpl = async (op, hooks) => {
			hooks.onLog("cloning https://user:hunter2@git.example.com/acme/shop.git");
			hooks.onLog("x".repeat(20_000));
			return { imageRef: op.imageRef, digest: `sha256:${"b".repeat(64)}`, sizeBytes: 1 };
		};
		await h.run(buildOp);
		const lines = h.transport.events("build.log").map((e) => e.line);
		expect(lines[0]).not.toContain("hunter2");
		expect(lines[1]?.length).toBeLessThanOrEqual(8192);
	});

	it("aborts a running build when the link drops", async () => {
		const started = deferred();
		h.builder.runBuildImpl = (_op, hooks) =>
			new Promise((_resolve, reject) => {
				started.resolve();
				hooks.signal.addEventListener("abort", () =>
					reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
				);
			});
		const command = h.send(buildOp);
		await started.promise;
		h.transport.goOffline();
		h.transport.goOnline();
		expect(h.builder.builds[0]?.signal.aborted).toBe(true);
		expectError(await h.result(command.id), "INTERNAL");
	});

	it("reports a failed build", async () => {
		h.builder.runBuildImpl = async () => {
			throw new Error("Dockerfile not found at ./Dockerfile");
		};
		expectError(await h.run(buildOp), "RUNTIME_ERROR", /Dockerfile not found/);
	});

	it("image.scan returns a ScanResult", async () => {
		const result = await h.run({ kind: "image.scan", image: "localhost:5001/acme/shop:abc123" });
		expect(result.ok).toBe(true);
		if (result.ok)
			expect(ScanResultSchema.parse(result.data)).toMatchObject({
				high: 1,
				top: [{ id: "CVE-2025-0001" }],
			});
	});

	it("refuses a scan result that does not match the contract", async () => {
		h.builder.scanImageImpl = async () => ({ critical: "many" }) as never;
		expect((await h.run({ kind: "image.scan", image: "x:1" })).ok).toBe(false);
	});
});

describe("results while offline", () => {
	it("keeps a finished result and delivers it when the link comes back", async () => {
		const release = deferred();
		h.runtime.applyImpl = async (d) => {
			await release.promise;
			return runningStatus(d.workloadId);
		};
		const command = h.send({ kind: "workload.apply", workload: workload() });
		await waitUntil(() => h.runtime.callsTo("apply").length === 1, "apply to start");
		h.transport.goOffline();
		release.resolve();
		await settle(50);
		expect(h.transport.results).toHaveLength(0);

		h.transport.goOnline();
		h.dispatcher.onLinkUp();
		expect((await h.result(command.id)).ok).toBe(true);
	});
});

describe("shutdown", () => {
	it("drain waits for in-flight operations and closes streams", async () => {
		await h.run({ kind: "stream.logs", streamId: "s1", ref: ref() });
		const gate = deferred();
		h.runtime.applyImpl = async (d) => {
			await gate.promise;
			return runningStatus(d.workloadId);
		};
		h.send({ kind: "workload.apply", workload: workload() });
		await waitUntil(() => h.runtime.callsTo("apply").length === 1, "apply to start");

		let drained = false;
		const draining = h.dispatcher.drain(2_000).then(() => {
			drained = true;
		});
		await settle(50);
		expect(h.dispatcher.openStreams).toBe(0);
		expect(drained).toBe(false);
		gate.resolve();
		await draining;
		expect(drained).toBe(true);
	});
});

describe("workload.release", () => {
	const releaseOp = (over: Record<string, unknown> = {}): OpInput => ({
		kind: "workload.release",
		releaseId: "rel_1",
		workload: workload(),
		command: ["npx", "prisma", "db", "push"],
		timeoutSec: 120,
		...over,
	});

	it("runs the command through the runtime and streams scrubbed output as release.log events", async () => {
		h.runtime.releaseImpl = async (_d, opts) => {
			opts.onLog("Applying schema");
			opts.onLog("cloning https://user:hunter2@git.example.com/acme/shop.git");
			return { exitCode: 0, timedOut: false, durationMs: 40 };
		};
		const result = await h.run(releaseOp());

		expect(result).toMatchObject({ ok: true, data: { exitCode: 0, timedOut: false } });
		const call = h.runtime.callsTo("release")[0];
		expect(call?.args[1]).toEqual(["npx", "prisma", "db", "push"]);
		expect(call?.args[2]).toBe(120);
		const logs = h.transport.events("release.log");
		expect(logs.map((e) => e.releaseId)).toEqual(["rel_1", "rel_1"]);
		expect(logs[0]?.line).toBe("Applying schema");
		expect(logs[1]?.line).not.toContain("hunter2");
	});

	it("returns a failing command as a normal result with its exit code", async () => {
		h.runtime.releaseImpl = async () => ({ exitCode: 3, timedOut: false, durationMs: 5 });
		expect(await h.run(releaseOp())).toMatchObject({ ok: true, data: { exitCode: 3 } });
	});

	it("rejects a policy violation locally and never reaches the runtime", async () => {
		const bad = workload("web", { spec: { env: { LD_PRELOAD: "/tmp/x.so" } } });
		const result = await h.run(releaseOp({ workload: bad }));
		expectError(result, "POLICY_VIOLATION", /ENV_FORBIDDEN_KEY/);
		expect(h.runtime.callsTo("release")).toHaveLength(0);
	});

	it("refuses credentials for a registry other than the image's", async () => {
		const base = workload("web", { image: "attacker.example.net/x:1" });
		const w = {
			...base,
			pullAuth: { server: "registry.example.com", username: "u", password: "p" },
		};
		expectError(await h.run(releaseOp({ workload: w })), "POLICY_VIOLATION", /different registry/);
		expect(h.runtime.callsTo("release")).toHaveLength(0);
	});

	it("does not register the workload, since it creates and changes nothing that serves", async () => {
		await h.run(releaseOp());
		expect(h.registry.list()).toHaveLength(0);
	});

	it("cancels the command when the link drops", async () => {
		const started = deferred();
		let signal: AbortSignal | undefined;
		h.runtime.releaseImpl = (_d, opts) =>
			new Promise((_resolve, reject) => {
				signal = opts.signal;
				started.resolve();
				opts.signal.addEventListener("abort", () =>
					reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
				);
			});
		h.send(releaseOp());
		await started.promise;
		h.transport.goOffline();
		await waitUntil(() => signal?.aborted === true, "the release to be cancelled");
	});
});
