import type { ImportStage, ImportStatus, ImportTls } from "@wcws/shared";
import { IMPORT_TIMEOUT_DEFAULT_SEC, IMPORT_TIMEOUT_MAX_SEC } from "@wcws/shared";
import type { EngineId } from "./database-model";

/** What the source section of the wizard edits. Strings, because that is what inputs hold. */
export interface ImportFormState {
	mode: "url" | "fields";
	url: string;
	/** "auto" lets the node look at the port. */
	engine: EngineId | "auto";
	host: string;
	port: string;
	username: string;
	password: string;
	database: string;
	authSource: string;
	tls: ImportTls;
}

export const EMPTY_IMPORT_FORM: ImportFormState = {
	mode: "url",
	url: "",
	engine: "auto",
	host: "",
	port: "",
	username: "",
	password: "",
	database: "",
	authSource: "",
	tls: "default",
};

export const TLS_OPTIONS: ReadonlyArray<{ value: ImportTls; label: string }> = [
	{ value: "default", label: "Client default" },
	{ value: "require", label: "Require TLS" },
	{ value: "verify", label: "Require TLS and verify the certificate" },
];

export const ENGINE_CHOICES: ReadonlyArray<{ value: ImportFormState["engine"]; label: string }> = [
	{ value: "auto", label: "Detect from the port" },
	{ value: "postgres", label: "PostgreSQL" },
	{ value: "mysql", label: "MySQL" },
	{ value: "mariadb", label: "MariaDB" },
	{ value: "mongo", label: "MongoDB" },
	{ value: "redis", label: "Redis" },
];

/** The first thing wrong with the source form, or null when it can be tested. */
export function sourceProblem(form: ImportFormState): string | null {
	if (form.mode === "url") {
		return /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(form.url.trim())
			? null
			: "Enter a connection URL such as postgresql://user:password@host:5432/database.";
	}
	if (form.host.trim() === "") return "Enter the host of the server to import from.";
	if (form.port.trim() !== "") {
		const port = Number(form.port);
		if (!Number.isInteger(port) || port < 1 || port > 65_535)
			return "The port is a number from 1 to 65535.";
	} else if (form.engine === "auto") {
		return "Enter the port, or choose the engine so Berth can use its usual port.";
	}
	if (form.engine !== "redis" && form.database.trim() === "" && form.engine !== "auto") {
		return "Enter the name of the database to import.";
	}
	return null;
}

/** The `source` the API takes. Empty optional fields are left out. */
export function toSourceInput(form: ImportFormState) {
	const tls = form.tls === "default" ? {} : { tls: form.tls };
	if (form.mode === "url") return { url: form.url.trim(), ...tls };
	const opt = (key: string, value: string) => (value.trim() === "" ? {} : { [key]: value.trim() });
	return {
		host: form.host.trim(),
		...(form.port.trim() === "" ? {} : { port: Number(form.port) }),
		...(form.engine === "auto" ? {} : { engine: form.engine }),
		...opt("database", form.database),
		...opt("authSource", form.authSource),
		...(form.username === "" ? {} : { username: form.username }),
		...(form.password === "" ? {} : { password: form.password }),
		...tls,
	};
}

export const TIMEOUT_CHOICES: ReadonlyArray<{ value: number; label: string }> = [
	{ value: IMPORT_TIMEOUT_DEFAULT_SEC, label: "1 hour" },
	{ value: 2 * 3600, label: "2 hours" },
	{ value: 4 * 3600, label: "4 hours" },
	{ value: IMPORT_TIMEOUT_MAX_SEC, label: "6 hours" },
];

/** Whether emptying the target is confirmed: the typed text is exactly the database name. */
export function wipeConfirmed(typed: string, databaseName: string): boolean {
	return typed === databaseName;
}

export const STAGE_LABEL: Record<ImportStage, string> = {
	starting: "Starting",
	check: "Fetching and checking the dump file",
	backup: "Backing up the target",
	wipe: "Emptying the target",
	import: "Copying the data",
	verify: "Comparing source and target",
	done: "Done",
};

export const IMPORT_STATUS_LABEL: Record<ImportStatus, string> = {
	running: "Running",
	succeeded: "Finished",
	failed: "Failed",
	canceled: "Canceled",
};

export const IMPORT_STATUS_TONE: Record<ImportStatus, "accent" | "success" | "danger" | "warn"> = {
	running: "accent",
	succeeded: "success",
	failed: "danger",
	canceled: "warn",
};

/** "42s", "3m 05s", "1h 02m". */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
	if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
	return `${s}s`;
}
