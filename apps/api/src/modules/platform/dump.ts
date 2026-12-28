import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { AppError } from "@wcws/shared";

/** The command looked up in PATH. The image installs it with the postgresql-client package. */
export const PG_DUMP_COMMAND = "pg_dump";

/** The most output a dump may produce before it is cut off, and the longest it may run. */
export const DUMP_MAX_BYTES = 512 * 1024 * 1024;
export const DUMP_TIMEOUT_MS = 10 * 60_000;
const STDERR_TAIL_BYTES = 4096;

export type DumpCommand = {
	/** Absolute path of the program. */
	file: string;
	/** One argument per element; nothing here is ever interpreted by a shell and no secret is in it. */
	argv: string[];
	/** The whole environment of the process: the password travels here and nowhere else. */
	env: Record<string, string>;
};

/** `postgres://user:pass@host:5432/db?sslmode=require`, taken apart without logging or returning the password. */
type ConnectionParts = {
	host: string;
	port: string;
	user: string;
	password: string;
	database: string;
	sslmode: string | null;
};

/** Values go to a program that parses its own options: one that starts with a dash could pass for an option, and whitespace or control characters have no place in a host, user or database name. */
const isSafeValue = (v: string): boolean =>
	v.length > 0 && !v.startsWith("-") && ![...v].some((c) => c <= " " || c === "\u007f");
const SSL_MODES: readonly string[] = [
	"disable",
	"allow",
	"prefer",
	"require",
	"verify-ca",
	"verify-full",
];

export function parseDatabaseUrl(databaseUrl: string): ConnectionParts {
	let url: URL;
	try {
		url = new URL(databaseUrl);
	} catch {
		throw new AppError("BAD_REQUEST", "The database URL is not valid.");
	}
	// Unix sockets are given as `?host=/var/run/postgresql`, which node-postgres style URLs use.
	const host = url.searchParams.get("host") ?? decodeURIComponent(url.hostname);
	const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
	const user = decodeURIComponent(url.username);
	const sslmode = url.searchParams.get("sslmode");
	if (!(isSafeValue(host) && isSafeValue(database) && isSafeValue(user))) {
		throw new AppError(
			"BAD_REQUEST",
			"The database connection settings cannot be used for a dump.",
		);
	}
	if (sslmode !== null && !SSL_MODES.includes(sslmode)) {
		throw new AppError(
			"BAD_REQUEST",
			"The database connection settings cannot be used for a dump.",
		);
	}
	return {
		host,
		port: url.port === "" ? "5432" : url.port,
		user,
		password: decodeURIComponent(url.password),
		database,
		sslmode,
	};
}

/**
 * The pg_dump invocation for the control-plane database: custom format (compressed, restorable with pg_restore),
 * no owners, never prompting. Connection details go in the arguments; the password only goes in `PGPASSWORD`, so
 * it is not visible in the process list. The environment is built from scratch and holds nothing else of ours
 * (no master key, no session secret).
 */
export function buildDumpCommand(
	databaseUrl: string,
	file: string,
	hostEnv: NodeJS.ProcessEnv = process.env,
): DumpCommand {
	const c = parseDatabaseUrl(databaseUrl);
	const env: Record<string, string> = {
		PATH: hostEnv.PATH ?? "",
		LC_ALL: "C",
		PGCONNECT_TIMEOUT: "10",
		PGAPPNAME: "wcws-platform-backup",
	};
	if (c.password !== "") env.PGPASSWORD = c.password;
	if (c.sslmode !== null) env.PGSSLMODE = c.sslmode;
	return {
		file,
		argv: [
			"--format=custom",
			"--no-owner",
			"--no-password",
			`--host=${c.host}`,
			`--port=${c.port}`,
			`--username=${c.user}`,
			`--dbname=${c.database}`,
		],
		env,
	};
}

/** Absolute path of `pg_dump` in the given PATH, or null when it is not installed. */
export async function findOnPath(
	command: string,
	pathVar: string = process.env.PATH ?? "",
): Promise<string | null> {
	for (const dir of pathVar.split(delimiter)) {
		if (dir === "") continue;
		const candidate = join(dir, command);
		try {
			await access(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Not here; try the next directory.
		}
	}
	return null;
}

export const NOT_AVAILABLE_MESSAGE =
	"Platform backups are not available: pg_dump was not found in the control plane's PATH. The release image installs the postgresql-client package; a custom image or a development run needs it too.";

export async function requirePgDump(pathVar?: string): Promise<string> {
	const found = await findOnPath(PG_DUMP_COMMAND, pathVar);
	if (!found)
		throw new AppError("RUNTIME_ERROR", NOT_AVAILABLE_MESSAGE, { reason: "pg_dump_missing" });
	return found;
}

/** What a running dump gives back: the dump bytes, and how it ended. */
export type RunningDump = {
	stdout: Readable;
	/** Resolves when the process ended cleanly; rejects (and has already destroyed `stdout`) otherwise. */
	finished: Promise<void>;
	/** Stop the process now; used when the consumer goes away. */
	abort(): void;
};

/** Starts the program. Injected in tests so no database or binary is needed. */
export type DumpRunner = (command: DumpCommand, limits: { timeoutMs: number }) => RunningDump;

/** Keep only the printable tail of what the program said, and drop anything that looks like a password. */
export function scrubStderr(text: string, password = ""): string {
	const trimmed = text.length > STDERR_TAIL_BYTES ? text.slice(-STDERR_TAIL_BYTES) : text;
	return (password === "" ? trimmed : trimmed.split(password).join("***"))
		.replace(/\s+/g, " ")
		.trim();
}

export const spawnDump: DumpRunner = (command, limits) => {
	const child = spawn(command.file, command.argv, {
		env: command.env,
		stdio: ["ignore", "pipe", "pipe"],
		shell: false,
	});
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
	});
	const timer = setTimeout(() => child.kill("SIGKILL"), limits.timeoutMs);
	timer.unref();
	const finished = new Promise<void>((resolve, reject) => {
		child.once("error", (err) => {
			clearTimeout(timer);
			child.stdout.destroy(err);
			reject(new AppError("RUNTIME_ERROR", `pg_dump could not be started: ${err.message}`));
		});
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			if (code === 0) return resolve();
			const reason =
				signal === "SIGKILL"
					? "it ran too long and was stopped"
					: scrubStderr(stderr, command.env.PGPASSWORD);
			const error = new AppError(
				"RUNTIME_ERROR",
				`pg_dump failed: ${reason || `exit code ${code}`}`,
			);
			child.stdout.destroy(error);
			reject(error);
		});
	});
	// A consumer that never awaits `finished` must not trigger an unhandled rejection.
	finished.catch(() => undefined);
	return { stdout: child.stdout, finished, abort: () => child.kill("SIGKILL") };
};
