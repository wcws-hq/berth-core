import {
	CommandVerificationError,
	generateSigningKeyPair,
	ReplayGuard,
	verifyCommand,
} from "@wcws/crypto";
import { AppError, type Op, type SignedCommand, type WorkloadRef } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { AgentHubImpl, type AgentLink } from "./hub";

const keys = generateSigningKeyPair();
const NODE = "nod_unit";

class MemoryLink implements AgentLink {
	readonly frames: string[] = [];
	closed: { code: number; reason: string } | null = null;
	bufferedAmount = 0;
	send(frame: string): void {
		if (this.closed) throw new Error("closed");
		this.frames.push(frame);
	}
	close(code: number, reason: string): void {
		this.closed = { code, reason };
	}
	/** The commands this link was asked to send, parsed from the wire. */
	commands(): Array<{ raw: unknown; id: string; op: Op }> {
		return this.frames.flatMap((f) => {
			const json = JSON.parse(f) as { type: string; command?: SignedCommand };
			return json.type === "command" && json.command
				? [{ raw: json.command, id: json.command.id, op: json.command.op }]
				: [];
		});
	}
}

const ref: WorkloadRef = {
	workloadId: "svc_1",
	orgSlug: "acme-corp",
	projectSlug: "storefront",
	environmentSlug: "production",
	name: "web",
};
const inspect: Op = { kind: "node.inspect" };

function setup(limits = {}) {
	const hub = new AgentHubImpl(keys.privateKeyPem, limits);
	const link = new MemoryLink();
	const session = hub.attach(NODE, link);
	return { hub, link, session };
}

describe("agent hub", () => {
	it("signs commands that a real verifier accepts and rejects tampered or foreign ones", async () => {
		const { hub, link, session } = setup();
		const call = hub.call(NODE, { kind: "workload.remove", ref, purgeVolumes: true });
		const [sent] = link.commands();
		if (!sent) throw new Error("nothing was sent");
		const verified = verifyCommand(sent.raw, keys.publicKeyPem, {
			agentId: NODE,
			replay: new ReplayGuard(),
		});
		expect(verified.op).toEqual({ kind: "workload.remove", ref, purgeVolumes: true });

		const tampered = {
			...(sent.raw as SignedCommand),
			op: { ...verified.op, purgeVolumes: false },
		};
		expect(() =>
			verifyCommand(tampered, keys.publicKeyPem, { agentId: NODE, replay: new ReplayGuard() }),
		).toThrow(CommandVerificationError);
		expect(() =>
			verifyCommand(sent.raw, keys.publicKeyPem, {
				agentId: "nod_other",
				replay: new ReplayGuard(),
			}),
		).toThrow(/another agent/);
		const other = generateSigningKeyPair();
		expect(() =>
			verifyCommand(sent.raw, other.publicKeyPem, { agentId: NODE, replay: new ReplayGuard() }),
		).toThrow(/signature/);

		session.receive({ type: "result", commandId: sent.id, ok: true, data: { done: true } });
		await expect(call).resolves.toEqual({ done: true });
	});

	it("correlates concurrent results by command id and ignores late or unknown ones", async () => {
		const { hub, link, session } = setup();
		const a = hub.call(NODE, inspect);
		const b = hub.call(NODE, { kind: "workload.status", refs: [ref] });
		const [ca, cb] = link.commands();
		session.receive({ type: "result", commandId: cb?.id ?? "", ok: true, data: "b" });
		session.receive({ type: "result", commandId: "cmd_unknown", ok: true, data: "x" });
		session.receive({ type: "result", commandId: ca?.id ?? "", ok: true, data: "a" });
		session.receive({ type: "result", commandId: ca?.id ?? "", ok: true, data: "again" });
		await expect(a).resolves.toBe("a");
		await expect(b).resolves.toBe("b");
	});

	it("times out with AGENT_TIMEOUT and frees the slot", async () => {
		const { hub } = setup({ maxPending: 1 });
		await expect(hub.call(NODE, inspect, { timeoutMs: 40 })).rejects.toMatchObject({
			code: "AGENT_TIMEOUT",
		});
		const next = hub.call(NODE, inspect, { timeoutMs: 40 });
		await expect(next).rejects.toMatchObject({ code: "AGENT_TIMEOUT" });
	});

	it("is offline for unknown nodes and after detach, and fails pending calls on detach", async () => {
		const { hub, session } = setup();
		await expect(hub.call("nod_nope", inspect)).rejects.toMatchObject({ code: "AGENT_OFFLINE" });
		const pending = hub.call(NODE, inspect, { timeoutMs: 5000 });
		expect(session.detach("test")).toBe(true);
		await expect(pending).rejects.toMatchObject({ code: "AGENT_OFFLINE" });
		expect(hub.isOnline(NODE)).toBe(false);
		expect(session.detach("again")).toBe(false);
	});

	it("caps in-flight commands, open streams and unsent bytes per node", async () => {
		const { hub, link } = setup({ maxPending: 2, maxStreams: 1, maxBufferedBytes: 1000 });
		const first = hub.call(NODE, inspect, { timeoutMs: 5000 });
		const second = hub.call(NODE, inspect, { timeoutMs: 5000 });
		await expect(hub.call(NODE, inspect)).rejects.toMatchObject({ code: "RATE_LIMITED" });
		for (const c of link.commands().slice(0, 1)) {
			hub.disconnect(NODE, "done");
			expect(c.id).toBeTruthy();
		}
		await expect(first).rejects.toMatchObject({ code: "AGENT_OFFLINE" });
		await expect(second).rejects.toMatchObject({ code: "AGENT_OFFLINE" });

		const fresh = setup({ maxBufferedBytes: 1000 });
		fresh.link.bufferedAmount = 5000;
		await expect(fresh.hub.call(NODE, inspect)).rejects.toMatchObject({ code: "RATE_LIMITED" });
		expect(fresh.link.frames).toHaveLength(0);
	});

	it("limits open streams per node and releases the slot when opening fails", async () => {
		const { hub, link, session } = setup({ maxStreams: 1 });
		const handlers = { onData: () => undefined, onEnd: () => undefined };
		const open = (streamId: string) =>
			hub.openStream(
				NODE,
				{ kind: "stream.logs", streamId, ref, tail: 1, follow: false },
				handlers,
			);
		const first = open("str_a");
		await expect(open("str_b")).rejects.toMatchObject({ code: "RATE_LIMITED" });
		const sent = link.commands()[0];
		session.receive({
			type: "result",
			commandId: sent?.id ?? "",
			ok: false,
			error: { code: "RUNTIME_ERROR", message: "no such container" },
		});
		await expect(first).rejects.toMatchObject({
			code: "RUNTIME_ERROR",
			message: "no such container",
		});
		const retry = open("str_b");
		const retrySent = link.commands()[1];
		session.receive({ type: "result", commandId: retrySent?.id ?? "", ok: true, data: {} });
		await expect(retry).resolves.toBeDefined();
	});

	it("refuses commands larger than the frame limit", async () => {
		const { hub, link } = setup();
		const huge = {
			kind: "build.run",
			buildId: "bld_1",
			repoUrl: "https://git.example.com/a/b.git",
			ref: "main",
			gitToken: "t".repeat(9 * 1024 * 1024),
			build: { type: "dockerfile", dockerfilePath: "Dockerfile", buildArgs: {} },
			imageRef: "registry.local/a:1",
		} as unknown as Op;
		const err = await hub.call(NODE, huge).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AppError);
		expect(err).toMatchObject({ code: "BAD_REQUEST" });
		expect(link.frames).toHaveLength(0);
	});

	it("closes the previous socket when a node reconnects and fails its pending calls", async () => {
		const hub = new AgentHubImpl(keys.privateKeyPem);
		const oldLink = new MemoryLink();
		const old = hub.attach(NODE, oldLink);
		const pending = hub.call(NODE, inspect, { timeoutMs: 5000 });
		const newLink = new MemoryLink();
		hub.attach(NODE, newLink);
		expect(oldLink.closed?.code).toBe(1000);
		await expect(pending).rejects.toMatchObject({ code: "AGENT_OFFLINE" });
		expect(old.detach("late close")).toBe(false);
		expect(hub.isOnline(NODE)).toBe(true);
	});

	it("reports a failed send as offline", async () => {
		const { hub, link } = setup();
		link.closed = { code: 1006, reason: "gone" };
		await expect(hub.call(NODE, inspect)).rejects.toMatchObject({ code: "AGENT_OFFLINE" });
	});

	it("counts only commands a restart of the agent would cut off, and holds new work until the agent is back", async () => {
		const { hub, link } = setup();
		const restart: Op = { kind: "workload.restart", ref };
		const sent = () => link.commands().map((c) => c.op.kind);
		const quiet = (call: Promise<unknown>) => void call.catch(() => undefined);

		quiet(hub.call(NODE, inspect, { timeoutMs: 5000 }));
		expect(hub.working(NODE)).toBe(0);
		quiet(hub.call(NODE, restart, { timeoutMs: 5000 }));
		expect(hub.working(NODE)).toBe(1);

		hub.holdWork(NODE, 60_000);
		await expect(hub.call(NODE, restart)).rejects.toMatchObject({
			code: "AGENT_OFFLINE",
			message: expect.stringContaining("restarting for an update"),
		});
		// Reads and the update command itself still go out.
		quiet(hub.call(NODE, inspect, { timeoutMs: 5000 }));
		quiet(
			hub.call(
				NODE,
				{
					kind: "agent.update",
					version: "9.9.9",
					artifactName: "berth-agent-9.9.9-linux-amd64.tar.gz",
					sizeBytes: 1,
					sha256: "a".repeat(64),
					grantId: "g".repeat(32),
				},
				{ timeoutMs: 5000 },
			),
		);
		expect(sent()).toEqual(["node.inspect", "workload.restart", "node.inspect", "agent.update"]);

		// The agent connecting again ends the hold.
		const next = new MemoryLink();
		hub.attach(NODE, next);
		quiet(hub.call(NODE, restart, { timeoutMs: 5000 }));
		expect(next.commands().map((c) => c.op.kind)).toEqual(["workload.restart"]);
		hub.disconnect(NODE, "test over");
	});

	it("counts an open terminal as work, and a log view not", async () => {
		const { hub, link, session } = setup();
		const handlers = { onData: () => undefined, onEnd: () => undefined };
		const answer = (): void =>
			session.receive({
				type: "result",
				commandId: link.commands().at(-1)?.id ?? "",
				ok: true,
				data: {},
			});
		const logs = hub.openStream(
			NODE,
			{ kind: "stream.logs", streamId: "str_logs", ref, tail: 1, follow: true },
			handlers,
		);
		answer();
		await logs;
		expect(hub.working(NODE)).toBe(0);

		const opening = hub.openStream(
			NODE,
			{ kind: "stream.exec", streamId: "str_term", ref, command: ["sh"], cols: 80, rows: 24 },
			handlers,
		);
		answer();
		const terminal = await opening;
		expect(hub.working(NODE)).toBe(1);
		terminal.close();
		expect(hub.working(NODE)).toBe(0);
		hub.disconnect(NODE, "test over");
	});

	it("lifts a hold by hand or after its time, whichever comes first", async () => {
		const { hub } = setup();
		const restart: Op = { kind: "workload.restart", ref };
		const refused = async () =>
			hub.call(NODE, restart, { timeoutMs: 20 }).then(
				() => "sent",
				(err: AppError) => err.code,
			);
		const lift = hub.holdWork(NODE, 60_000);
		expect(await refused()).toBe("AGENT_OFFLINE");
		lift();
		expect(await refused()).toBe("AGENT_TIMEOUT");
		hub.holdWork(NODE, 30);
		expect(await refused()).toBe("AGENT_OFFLINE");
		await new Promise((r) => setTimeout(r, 60));
		expect(await refused()).toBe("AGENT_TIMEOUT");
	});

	it("stops tracking new workloads beyond the per-node status limit", () => {
		const { hub, session } = setup({ maxStatuses: 2 });
		const status = (workloadId: string, readyReplicas = 0) => ({
			workloadId,
			phase: "running" as const,
			readyReplicas,
			desiredReplicas: 1,
			updatedAt: new Date().toISOString(),
		});
		session.receive({
			type: "heartbeat",
			ts: Date.now(),
			node: { cpuPercent: 1, memoryUsedMiB: 1, memoryTotalMiB: 2 },
			workloads: [],
			statuses: [status("a"), status("b"), status("c")],
		});
		expect(
			hub
				.latestStatuses(NODE)
				.map((s) => s.workloadId)
				.sort(),
		).toEqual(["a", "b"]);
		// Known workloads keep updating.
		session.receive({ type: "event", event: "workload.status", status: status("a", 1) });
		expect(hub.latestStatuses(NODE).find((s) => s.workloadId === "a")?.readyReplicas).toBe(1);
	});
});
