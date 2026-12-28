import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { ensureSetupToken, setupUrl } from "@wcws/db";
import { flushLogging, getLogger, initLogging, installCrashHandlers } from "@wcws/logger";
import { createApp } from "./app";
import { createRuntime } from "./bootstrap";
import { configWarnings, loadConfig } from "./config";
import { runShutdown, type ShutdownStep } from "./lifecycle";
import { startAutoscale } from "./modules/autoscale";
import { startBackupScheduler } from "./modules/backup";
import { startCertificateMonitor } from "./modules/certificate";
import { startDatabaseImports } from "./modules/database";
import { deployEngineRunning, startDeployEngine, stopDeployEngine } from "./modules/deploy";
import { startGateway } from "./modules/gateway";
import { tryGetGatewayHub } from "./modules/gateway/hub";
import { startImageScans } from "./modules/imageScan";
import { startImageUpdates } from "./modules/imageUpdate";
import { startCleanupScheduler } from "./modules/node";
import { startNotifications } from "./modules/notification";
import { startPlatformBackupScheduler } from "./modules/platform";
import { startRetentionScheduler } from "./modules/retention";
import { startScheduleScheduler } from "./modules/schedule";
import { setDeployEngine as setTemplateDeployEngine } from "./modules/template";
import { attachTerminal } from "./modules/terminal";
import { startAgentFollower, startUpdateChecker } from "./modules/updates";
import { startUploadCleanup } from "./modules/upload";
import { startUptime } from "./modules/uptime";
import { setDeployEngine } from "./modules/webhook";

const UPLOAD_REQUEST_TIMEOUT_MS = 20 * 60_000;
/** Connections beyond this are refused instead of exhausting file descriptors. */
const MAX_CONNECTIONS = 4096;
/** How long in-flight requests get to finish after SIGTERM before their connections are cut. */
const MAX_DRAIN_MS = 10_000;

async function main(): Promise<void> {
	const config = loadConfig();
	await initLogging({
		service: "api",
		level: config.logLevel,
		dir: config.paths.logs,
		pretty: process.stdout.isTTY && !config.production,
	});
	const log = getLogger("main");
	installCrashHandlers({ log, exit: (code) => process.exit(code), flush: flushLogging });
	for (const warning of configWarnings(config)) log.warn(warning);

	const runtime = await createRuntime(config);
	const { deps } = runtime;

	const token = await ensureSetupToken(deps.db, config.dataDir);
	if (token) {
		log.warn(
			{ file: config.paths.setupToken },
			`First run: open ${setupUrl(config.baseUrl, token)} to create the owner account`,
		);
	}

	const gateway = await startGateway(deps);
	const engine = await startDeployEngine(deps);
	setDeployEngine(engine);
	setTemplateDeployEngine(engine);
	deps.readiness.require("deploy-engine", deployEngineRunning);
	deps.readiness.require("agent-gateway", () => tryGetGatewayHub() !== null);
	const stoppable = {
		"backup scheduler": startBackupScheduler(deps),
		"platform backup scheduler": startPlatformBackupScheduler(deps),
		notifications: startNotifications(deps),
		"schedule scheduler": startScheduleScheduler(deps),
		autoscale: startAutoscale(deps),
		"cleanup scheduler": startCleanupScheduler(deps),
		"upload cleanup": startUploadCleanup(deps.db, config),
		"certificate monitor": startCertificateMonitor(deps),
		"update checker": startUpdateChecker(deps),
		"agent updates": startAgentFollower(deps),
		"image update checker": startImageUpdates(deps),
		"image scanner": startImageScans(deps),
		retention: startRetentionScheduler(deps.db, config.retention),
		uptime: startUptime(deps),
		"database imports": await startDatabaseImports(deps),
	};

	const app = createApp(deps);
	const server = createServer(getRequestListener(app.fetch));
	// The default 5 minutes for a whole request would cut off a 200 MiB archive on a slow link.
	server.requestTimeout = UPLOAD_REQUEST_TIMEOUT_MS;
	server.maxConnections = MAX_CONNECTIONS;
	const terminals = attachTerminal(server, deps);
	server.once("error", (err) => {
		log.fatal({ err }, "http server failed");
		flushLogging();
		process.exit(1);
	});
	server.listen(config.port, config.bind, () => {
		log.info(
			{
				bind: config.bind,
				port: config.port,
				baseUrl: config.baseUrl,
				production: config.production,
			},
			"api listening",
		);
	});

	const steps: ShutdownStep[] = [
		{
			// Stop accepting: readiness goes 503, new requests are refused, live streams and terminals are cut,
			// and requests already running get a short time to finish before their sockets are closed.
			name: "http",
			run: async () => {
				deps.readiness.startDraining();
				const closed = Promise.withResolvers<void>();
				server.close(() => closed.resolve());
				server.closeIdleConnections();
				const streams = deps.readiness.destroyStreams();
				terminals.close();
				const drain = Math.min(MAX_DRAIN_MS, config.shutdownTimeoutMs * 0.4);
				const cut = setTimeout(() => {
					log.warn("requests still running after the drain period, closing their connections");
					server.closeAllConnections();
				}, drain);
				log.info({ streams, drainMs: drain }, "draining http");
				await closed.promise;
				clearTimeout(cut);
			},
		},
		{
			name: "background jobs",
			run: async () => {
				const entries = Object.entries(stoppable);
				const results = await Promise.allSettled(entries.map(([, job]) => job.stop()));
				const failures = results.flatMap((r, i) =>
					r.status === "rejected" ? [[entries[i]?.[0], r.reason]] : [],
				);
				for (const [name, err] of failures)
					log.error({ err, job: name }, "error stopping a background job");
				if (failures.length > 0)
					throw new Error(`${failures.length} background job(s) did not stop cleanly`);
			},
		},
		{
			// Running deployments are aborted and marked interrupted; the next start reports them.
			name: "deploy engine",
			run: async () => {
				setTemplateDeployEngine(null);
				setDeployEngine(null);
				await stopDeployEngine();
			},
		},
		{ name: "agent gateway", run: () => gateway.close() },
		{ name: "database", run: () => runtime.close() },
	];

	let stopping = false;
	const shutdown = (signal: string) => {
		if (stopping) return;
		stopping = true;
		log.info({ signal, timeoutMs: config.shutdownTimeoutMs }, "shutting down");
		void runShutdown({
			steps,
			timeoutMs: config.shutdownTimeoutMs,
			log,
			exit: (code) => {
				flushLogging();
				process.exit(code);
			},
		});
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err: unknown) => {
	// The logger may not be initialised yet (config errors), so write the failure directly.
	const reason = err instanceof Error ? err.message : String(err);
	process.stderr.write(`wcws-api failed to start: ${reason}\n`);
	flushLogging();
	process.exit(1);
});
