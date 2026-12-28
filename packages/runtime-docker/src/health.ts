import type { Health } from "@wcws/shared";
import { DEFAULT_STABLE_MS } from "./constants";
import { abortError, type Engine, errorMessage, sleep, throwIfAborted } from "./engine";

/** What the gate needs to know about one replica. */
export type GateTarget = { id: string; name: string; network: string };

class HealthGateError extends Error {
	constructor(
		message: string,
		readonly target: GateTarget,
	) {
		super(message);
		this.name = "HealthGateError";
	}
}

/**
 * argv for the probe container, or undefined for `cmd` checks (those run inside the workload).
 * Probes run on the environment network, so they need nothing from the user's image.
 */
export function probeArgv(health: Health, host: string): string[] | undefined {
	switch (health.type) {
		case "http": {
			const url = new URL(`http://${host}:${health.port}${health.path}`);
			if (url.hostname !== host)
				throw new Error(`Health path ${JSON.stringify(health.path)} changes the probe target.`);
			return ["wget", "-q", "-T", String(health.timeoutSec), "-O", "/dev/null", url.toString()];
		}
		case "tcp":
			return ["nc", "-z", "-w", String(health.timeoutSec), host, String(health.port)];
		case "cmd":
			return undefined;
	}
}

type ProbeResult = { ok: boolean; detail: string };

async function runCmdProbe(
	engine: Engine,
	target: GateTarget,
	health: Extract<Health, { type: "cmd" }>,
): Promise<ProbeResult> {
	const container = engine.docker.getContainer(target.id);
	const exec = await container.exec({
		Cmd: health.command,
		AttachStdout: true,
		AttachStderr: true,
	});
	const stream = await exec.start({ hijack: false, Detach: false });
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, health.timeoutSec * 1000);
		stream.on("end", () => {
			clearTimeout(timer);
			resolve();
		});
		stream.on("error", () => {
			clearTimeout(timer);
			resolve();
		});
		stream.resume();
	});
	const info = await exec.inspect();
	if (info.Running)
		return { ok: false, detail: `health command did not finish within ${health.timeoutSec}s` };
	return info.ExitCode === 0
		? { ok: true, detail: "" }
		: { ok: false, detail: `health command exited with code ${info.ExitCode}` };
}

async function probeOnce(
	engine: Engine,
	target: GateTarget,
	health: Health,
	signal?: AbortSignal,
): Promise<ProbeResult> {
	try {
		if (health.type === "cmd") return await runCmdProbe(engine, target, health);
		const cmd = probeArgv(health, target.name);
		if (!cmd) return { ok: false, detail: "unsupported probe" };
		const result = await engine.runJob({
			cmd,
			network: target.network,
			timeoutMs: (health.timeoutSec + 10) * 1000,
			signal,
		});
		if (result.exitCode === 0) return { ok: true, detail: "" };
		const reason = result.timedOut
			? "timed out"
			: result.output.split("\n").pop() || `exit code ${result.exitCode}`;
		return { ok: false, detail: `${health.type} check failed: ${reason}` };
	} catch (err) {
		if (signal?.aborted) throw abortError();
		return { ok: false, detail: `probe error: ${errorMessage(err)}` };
	}
}

async function assertRunning(engine: Engine, target: GateTarget): Promise<number> {
	const info = await engine.docker.getContainer(target.id).inspect();
	if (!info.State.Running || info.State.Restarting) {
		const { State } = info;
		let how = `exited with code ${State.ExitCode}`;
		if (State.OOMKilled) how = "was killed because it ran out of memory";
		else if (State.Restarting) how = `is crash-looping, last exit code ${State.ExitCode}`;
		const tail = await engine.tailLogs(target.id, 15);
		throw new HealthGateError(
			`Container ${target.name} ${how}.${tail ? ` Last output: ${tail}` : ""}`,
			target,
		);
	}
	return info.RestartCount;
}

/**
 * Blocks until the replica is healthy. With a spec health check the first successful probe
 * after the start period wins. Without one the replica has to stay running, without
 * restarting, for a few seconds.
 */
export async function waitHealthy(
	engine: Engine,
	target: GateTarget,
	health: Health | undefined,
	signal: AbortSignal,
	stableMs = DEFAULT_STABLE_MS,
): Promise<void> {
	const began = Date.now();
	const startRestarts = await assertRunning(engine, target);
	if (!health) {
		while (Date.now() - began < stableMs) {
			await sleep(500, signal);
			const restarts = await assertRunning(engine, target);
			if (restarts !== startRestarts) {
				throw new HealthGateError(`Container ${target.name} restarted during startup.`, target);
			}
		}
		return;
	}
	const deadline =
		began + health.startPeriodSec * 1000 + health.retries * health.intervalSec * 1000;
	let lastDetail = "no probe completed";
	const pollMs = Math.min(health.intervalSec, 2) * 1000;
	for (;;) {
		throwIfAborted(signal);
		await assertRunning(engine, target);
		const result = await probeOnce(engine, target, health, signal);
		if (result.ok) return;
		lastDetail = result.detail;
		if (Date.now() >= deadline) {
			throw new HealthGateError(
				`Container ${target.name} did not become healthy within ${Math.round((Date.now() - began) / 1000)}s (${lastDetail}).`,
				target,
			);
		}
		await sleep(pollMs, signal);
	}
}

/**
 * Keeps probing for `durationMs` and fails once `retries` consecutive probes fail. Used by the
 * canary strategy while real traffic reaches the new revision.
 */
export async function monitorHealthy(
	engine: Engine,
	target: GateTarget,
	health: Health | undefined,
	durationMs: number,
	signal: AbortSignal,
): Promise<void> {
	const end = Date.now() + durationMs;
	const retries = health?.retries ?? 1;
	const pollMs = Math.min(health?.intervalSec ?? 1, 2) * 1000;
	let failures = 0;
	let lastDetail = "";
	while (Date.now() < end) {
		await assertRunning(engine, target);
		if (health) {
			const result = await probeOnce(engine, target, health, signal);
			failures = result.ok ? 0 : failures + 1;
			lastDetail = result.detail;
			if (failures >= retries) {
				throw new HealthGateError(
					`Canary ${target.name} failed ${failures} consecutive health checks (${lastDetail}).`,
					target,
				);
			}
		}
		await sleep(Math.min(pollMs, Math.max(0, end - Date.now())), signal);
	}
}
