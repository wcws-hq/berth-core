import { isIP } from "node:net";
import {
	AppError,
	type DatabaseEngine,
	DatabaseEngineSchema,
	type ImportTls,
	ImportTlsSchema,
	isAddressAllowed,
	isMetadataAddress,
} from "@wcws/shared";
import { databaseCatalog } from "@wcws/templates";
import { z } from "zod";
import type { ImportEndpoint } from "./import-scripts";

/**
 * Where the data comes from, as the operator typed it: a connection URL, or separate fields. The password is part of
 * this value only while a request is handled and while an import runs; it is never stored, logged or audited.
 */
export const ImportSourceInput = z
	.object({
		url: z.string().trim().min(1).max(2048).optional(),
		/** Names the engine in fields mode. A URL names it by its scheme. */
		engine: DatabaseEngineSchema.optional(),
		host: z.string().trim().max(253).optional(),
		port: z.number().int().min(1).max(65_535).optional(),
		username: z.string().max(256).optional(),
		password: z.string().max(1024).optional(),
		database: z.string().trim().max(256).optional(),
		tls: ImportTlsSchema.optional(),
		/** MongoDB: the database the user is defined in. */
		authSource: z.string().trim().max(128).optional(),
	})
	.refine((v) => v.url !== undefined || (v.host !== undefined && v.host !== ""), {
		message: "Give a connection URL or a host.",
	});
export type ImportSourceInput = z.infer<typeof ImportSourceInput>;

export type ResolvedSource = {
	/** The engine the URL scheme or the operator named; null when it has to be found out by looking at the port. */
	engineHint: DatabaseEngine | null;
	endpoint: ImportEndpoint;
};

const SCHEMES: Record<string, DatabaseEngine> = {
	"postgres:": "postgres",
	"postgresql:": "postgres",
	"mysql:": "mysql",
	"mariadb:": "mariadb",
	"mongodb:": "mongo",
	"redis:": "redis",
	"rediss:": "redis",
};

const HOST_RE = /^[A-Za-z0-9._:-]+$/;

const bad = (message: string): AppError => new AppError("BAD_REQUEST", message);

/** TLS as a URL spells it: `sslmode=` (PostgreSQL), `ssl=` and `tls=`, `ssl-mode=` (MySQL), or a `rediss` scheme. */
function tlsOfUrl(url: URL): ImportTls | null {
	const p = url.searchParams;
	const mode = (p.get("sslmode") ?? p.get("ssl-mode") ?? p.get("ssl_mode") ?? "").toLowerCase();
	if (mode === "verify-full" || mode === "verify-ca" || mode.startsWith("verify")) return "verify";
	if (mode === "require" || mode === "required") return "require";
	if (mode !== "") return "default";
	const flag = (p.get("tls") ?? p.get("ssl") ?? "").toLowerCase();
	if (flag === "true" || flag === "1") return "require";
	return url.protocol === "rediss:" ? "require" : null;
}

function engineOfUrl(url: URL): DatabaseEngine {
	if (url.protocol === "mongodb+srv:") {
		throw bad(
			"mongodb+srv URLs look up other host names, which Berth cannot check. Use a plain mongodb://host:port URL.",
		);
	}
	const engine = SCHEMES[url.protocol];
	if (!engine) {
		throw bad(
			`The URL scheme "${url.protocol.replace(/:$/, "")}" is not supported. Use postgresql://, mysql://, mariadb://, mongodb:// or redis://.`,
		);
	}
	return engine;
}

function parseUrl(raw: string): URL {
	try {
		return new URL(raw);
	} catch {
		throw bad("That is not a valid connection URL.");
	}
}

const decode = (value: string): string => {
	try {
		return decodeURIComponent(value);
	} catch {
		throw bad("The connection URL has a badly encoded user name, password or database name.");
	}
};

/** Fields from the URL; the operator's own field values, when given, win over them. */
function fromUrl(url: URL): ResolvedSource {
	const engine = engineOfUrl(url);
	const path = decode(url.pathname.replace(/^\//, ""));
	return {
		engineHint: engine,
		endpoint: {
			host: url.hostname.replace(/^\[|\]$/g, ""),
			port: url.port === "" ? databaseCatalog[engine].port : Number(url.port),
			username: decode(url.username),
			password: decode(url.password),
			database: path,
			tls: tlsOfUrl(url) ?? "default",
			authSource: url.searchParams.get("authSource"),
		},
	};
}

/**
 * Turns what the operator typed into one source description, or refuses it with a plain reason. A URL fixes the
 * engine by its scheme; separate fields may name it, or leave it to be found by looking at the port.
 */
export function resolveSource(input: ImportSourceInput): ResolvedSource {
	const base: ResolvedSource =
		input.url !== undefined
			? fromUrl(parseUrl(input.url))
			: {
					engineHint: input.engine ?? null,
					endpoint: {
						host: "",
						port: input.port ?? 0,
						username: "",
						password: "",
						database: "",
						tls: "default",
						authSource: null,
					},
				};
	const e = base.endpoint;
	const engine = base.engineHint;
	const host = (input.host !== undefined && input.host !== "" ? input.host : e.host).replace(
		/^\[|\]$/g,
		"",
	);
	if (host === "" || !HOST_RE.test(host)) {
		throw bad("The host must be a host name or an IP address.");
	}
	const port = input.url !== undefined ? (input.port ?? e.port) : (input.port ?? 0);
	const resolvedPort = port > 0 ? port : engine ? databaseCatalog[engine].port : 0;
	if (resolvedPort === 0)
		throw bad("Enter the port, or choose the engine so Berth can use its usual port.");
	const database = (input.database ?? e.database).trim();
	if (engine === "redis") {
		if (database !== "" && !/^\d{1,3}$/.test(database)) {
			throw bad("For Redis the database is a number, usually 0.");
		}
	} else if (engine !== null && database === "") {
		throw bad("Name the database to import: put it in the URL path or fill in the database field.");
	}
	return {
		engineHint: engine,
		endpoint: {
			host,
			port: resolvedPort,
			username: input.username ?? e.username,
			password: input.password ?? e.password,
			database: engine === "redis" && database === "" ? "0" : database,
			tls: input.tls ?? e.tls,
			authSource: input.authSource ?? e.authSource,
		},
	};
}

/** Host names that can only mean this machine or a local network. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa"];
/** Names of cloud metadata services. Never allowed. */
const METADATA_NAMES: readonly string[] = [
	"metadata.google.internal",
	"metadata.goog",
	"instance-data",
];

/**
 * The control plane's own check of the source host, before any job is queued. Cloud metadata and link-local
 * addresses are refused always; loopback and private addresses unless the organization allows private import
 * sources. A name is checked as far as its spelling goes: the node resolves it itself, checks every address it
 * stands for, and pins the checked address for the job, which is the check that cannot be talked around.
 */
export function assertSourceAllowed(host: string, allowPrivate: boolean): void {
	const name = host.toLowerCase();
	if (isIP(name) !== 0) {
		if (isMetadataAddress(name)) {
			throw new AppError(
				"POLICY_VIOLATION",
				"That address belongs to a cloud metadata service or is link-local. Berth never connects to it.",
			);
		}
		if (!isAddressAllowed(name, allowPrivate)) throw privateSourceRefused();
		return;
	}
	if (METADATA_NAMES.includes(name)) {
		throw new AppError(
			"POLICY_VIOLATION",
			"That name belongs to a cloud metadata service. Berth never connects to it.",
		);
	}
	if (!allowPrivate && (name === "localhost" || LOCAL_SUFFIXES.some((s) => name.endsWith(s)))) {
		throw privateSourceRefused();
	}
}

function privateSourceRefused(): AppError {
	return new AppError(
		"POLICY_VIOLATION",
		"That address is on this machine or a private network. An owner can allow private import sources under Settings, Policy.",
	);
}
