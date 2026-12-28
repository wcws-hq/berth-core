import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { flushLogging, getLogger, initLogging, installCrashHandlers } from "@wcws/logger";
import { RUNTIME_KINDS, type RuntimeKind, RuntimeKindSchema } from "@wcws/shared";
import { Agent } from "./agent";
import {
	AGENT_VERSION,
	type AgentIdentity,
	certificateExpiry,
	defaultDataDir,
	IdentityError,
	loadIdentity,
	readState,
} from "./config";
import { EnrollmentError, enroll } from "./enroll";
import { createRuntime } from "./runtime-factory";
import { errorMessage } from "./util";

const USAGE = `wcws-agent ${AGENT_VERSION}

Usage:
  wcws-agent enroll --token <join-token> [--runtime docker|kubernetes]
                    [--kubeconfig <path>] [--context <name>]
                    [--data-dir <dir>] [--enable-build]
  wcws-agent run    [--data-dir <dir>]
  wcws-agent status [--data-dir <dir>]

The join token may also be given in WCWS_JOIN_TOKEN. The data directory defaults to
WCWS_DATA_DIR, or ./data.
`;

const DAY_MS = 24 * 60 * 60 * 1000;
/** After SIGTERM/SIGINT the agent has this long to drain and flush before it exits non-zero. */
const STOP_TIMEOUT_MS = 30_000;

export type CliIo = { out(text: string): void; err(text: string): void };

const processIo: CliIo = {
	out: (text) => void process.stdout.write(text),
	err: (text) => void process.stderr.write(text),
};

class UsageError extends Error {}

type CliArgs = {
	command: string | undefined;
	extra: string[];
	token: string | undefined;
	runtime: string | undefined;
	kubeconfig: string | undefined;
	context: string | undefined;
	dataDir: string | undefined;
	enableBuild: boolean;
	help: boolean;
};

function parse(argv: string[]): CliArgs {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		strict: true,
		options: {
			token: { type: "string" },
			runtime: { type: "string" },
			kubeconfig: { type: "string" },
			context: { type: "string" },
			"data-dir": { type: "string" },
			"enable-build": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	const [command, ...extra] = positionals;
	return {
		command,
		extra,
		token: values.token,
		runtime: values.runtime,
		kubeconfig: values.kubeconfig,
		context: values.context,
		dataDir: values["data-dir"],
		enableBuild: values["enable-build"] ?? false,
		help: values.help ?? false,
	};
}

function runtimeFrom(args: CliArgs): RuntimeKind {
	const raw = args.runtime ?? "docker";
	const parsed = RuntimeKindSchema.safeParse(raw);
	if (!parsed.success)
		throw new UsageError(`--runtime must be one of: ${RUNTIME_KINDS.join(", ")}.`);
	return parsed.data;
}

async function enrollCommand(args: CliArgs, io: CliIo): Promise<number> {
	const token = args.token ?? process.env.WCWS_JOIN_TOKEN;
	if (!token) throw new UsageError("enroll needs --token <join-token> (or WCWS_JOIN_TOKEN).");
	const runtime = runtimeFrom(args);
	if (runtime === "docker" && (args.kubeconfig || args.context)) {
		throw new UsageError("--kubeconfig and --context only apply to --runtime kubernetes.");
	}
	const kubeconfigPath = args.kubeconfig ? resolve(args.kubeconfig) : undefined;
	if (kubeconfigPath && !existsSync(kubeconfigPath))
		throw new UsageError(`No such kubeconfig: ${kubeconfigPath}`);
	const inCluster =
		runtime === "kubernetes" && !kubeconfigPath && Boolean(process.env.KUBERNETES_SERVICE_HOST);
	const dataDir = resolve(args.dataDir ?? defaultDataDir());
	const choice = { runtime, kubeconfigPath, kubeContext: args.context, inCluster };

	await initLogging({ service: "agent", level: "info", pretty: Boolean(process.stdout.isTTY) });
	try {
		const result = await enroll({
			token,
			dataDir,
			...choice,
			enableBuild: args.enableBuild,
			// Prove the engine is reachable before the single-use token is spent.
			preflight: async () => (await createRuntime(choice, dataDir)).ping(),
		});
		io.out(
			[
				`Enrolled as ${result.agentId}`,
				`  gateway      ${result.gatewayUrl}`,
				`  certificate  valid until ${result.certExpiresAt}`,
				`  identity     ${resolve(dataDir, "agent")}`,
				"",
				`Start the agent with: wcws-agent run --data-dir ${dataDir}`,
				"",
			].join("\n"),
		);
		return 0;
	} catch (e) {
		if (e instanceof EnrollmentError || e instanceof IdentityError) {
			io.err(`Enrollment failed: ${e.message}\n`);
			return 1;
		}
		throw e;
	}
}

async function runCommand(args: CliArgs, io: CliIo): Promise<number> {
	const dataDir = resolve(args.dataDir ?? defaultDataDir());
	let identity: AgentIdentity;
	try {
		identity = await loadIdentity(dataDir);
	} catch (e) {
		if (e instanceof IdentityError) {
			io.err(`${e.message}\n`);
			return 1;
		}
		throw e;
	}
	await initLogging({
		service: "agent",
		level: "info",
		pretty: Boolean(process.stdout.isTTY),
		dir: join(dataDir, "logs"),
	});
	const log = getLogger("agent.main");

	const runtime = await createRuntime(identity.config, dataDir);
	await runtime.ping().catch((e: unknown) => {
		log.error({ err: errorMessage(e) }, "the runtime is not reachable yet; will keep retrying");
	});
	// The systemd unit sets these only when the root-owned swap units were installed next to it (install-agent.sh).
	const keyFile = process.env.WCWS_RELEASE_KEY_FILE;
	const selfUpdate =
		process.env.WCWS_AGENT_SELF_UPDATE === "1" && keyFile && !identity.config.inCluster
			? { keyFile, extraKeysDir: process.env.WCWS_RELEASE_KEYS_DIR }
			: undefined;
	const wakerPort = Number(process.env.WCWS_WAKER_PORT);
	const waker =
		Number.isInteger(wakerPort) && wakerPort >= 1024 && wakerPort <= 65_535
			? { port: wakerPort }
			: undefined;
	const agent = new Agent({ identity, runtime, dataDir, selfUpdate, waker });

	const uninstallCrashHandlers = installCrashHandlers({
		log,
		exit: (code) => process.exit(code),
		flush: flushLogging,
	});
	let signals = 0;
	let hardStop: NodeJS.Timeout | undefined;
	const onSignal = (signal: NodeJS.Signals): void => {
		signals++;
		if (signals > 1) {
			log.warn("second signal received; exiting immediately");
			flushLogging();
			process.exit(130);
		}
		log.info({ signal }, "stop requested");
		// A hung engine or socket call must not keep a stopping agent alive: give up after the grace period.
		hardStop = setTimeout(() => {
			log.error({ timeoutMs: STOP_TIMEOUT_MS }, "the agent did not stop in time, exiting");
			flushLogging();
			process.exit(1);
		}, STOP_TIMEOUT_MS);
		void agent.stop();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		await agent.start();
		await agent.stop();
	} finally {
		clearTimeout(hardStop);
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		uninstallCrashHandlers();
	}
	return 0;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return typeof e === "object" && e !== null && "code" in e && e.code === "EPERM";
	}
}

async function statusCommand(args: CliArgs, io: CliIo): Promise<number> {
	const dataDir = resolve(args.dataDir ?? defaultDataDir());
	let identity: AgentIdentity;
	try {
		identity = await loadIdentity(dataDir, { allowExpired: true });
	} catch (e) {
		if (e instanceof IdentityError) {
			io.out(`Not enrolled: ${e.message}\n`);
			return 1;
		}
		throw e;
	}
	const { config } = identity;
	const expiry = certificateExpiry(identity.certPem);
	const daysLeft = Math.floor((expiry.getTime() - Date.now()) / DAY_MS);
	const state = await readState(dataDir);
	const process_ =
		state && isAlive(state.pid)
			? `running (pid ${state.pid}), ${state.connected ? "connected" : "not connected"} since ${state.since}`
			: "not running";
	io.out(
		[
			`agent        ${config.agentId}`,
			`gateway      ${config.gatewayUrl}`,
			`runtime      ${config.runtime}${config.runtime === "kubernetes" && config.kubeContext ? ` (context ${config.kubeContext})` : ""}`,
			`build        ${config.enableBuild ? "enabled" : "disabled"}`,
			`certificate  ${daysLeft < 0 ? "EXPIRED" : `${daysLeft} days left`} (${expiry.toISOString()})`,
			`process      ${process_}`,
			"",
		].join("\n"),
	);
	return daysLeft < 0 ? 1 : 0;
}

/** Returns the process exit code. 0 success, 1 failure, 2 usage error. */
export async function runCli(argv: string[], io: CliIo = processIo): Promise<number> {
	try {
		const args = parse(argv);
		const { command, extra } = args;
		if (args.help || !command) {
			io.out(USAGE);
			return command || args.help ? 0 : 2;
		}
		if (extra.length > 0) throw new UsageError(`Unexpected argument: ${extra[0]}`);
		switch (command) {
			case "enroll":
				return await enrollCommand(args, io);
			case "run":
				return await runCommand(args, io);
			case "status":
				return await statusCommand(args, io);
			default:
				throw new UsageError(`Unknown command: ${command}`);
		}
	} catch (e) {
		if (
			e instanceof UsageError ||
			(e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS"))
		) {
			io.err(`${errorMessage(e)}\n\n${USAGE}`);
			return 2;
		}
		io.err(`${errorMessage(e)}\n`);
		return 1;
	}
}
