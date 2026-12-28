import { ENV_KEY_RE, type ServiceSpecInput, SLUG_RE } from "@wcws/shared";
import {
	type Context,
	type Dict,
	interpolateOrThrow,
	isDict,
	rewriteHosts,
	unsupported,
} from "./context";
import { TemplateDefinitionError } from "./errors";
import { imageProfile } from "./images";
import { parseDurationSeconds, type Resolved, splitCommand } from "./interpolate";

const SUPPORTED_KEYS = new Set([
	"image",
	"environment",
	"env_file",
	"command",
	"entrypoint",
	"expose",
	"ports",
	"volumes",
	"depends_on",
	"healthcheck",
	"user",
	"working_dir",
]);
// Runtime-managed or cosmetic; dropping them does not change what runs.
export const IGNORED_KEYS = new Set([
	"restart",
	"logging",
	"init",
	"tty",
	"stdin_open",
	"pull_policy",
	"platform",
	"stop_grace_period",
	"stop_signal",
]);
export const UNSUPPORTED_REASONS: Record<string, string> = {
	build: "building from a source context is not supported in templates, use a published image",
	privileged: "privileged containers are forbidden by platform policy",
	network_mode:
		"custom or host network modes are not supported, services share one environment network",
	networks: "custom networks are not supported, services share one environment network",
	cap_add: "extra Linux capabilities are not supported by the restricted security profile",
	cap_drop: "capabilities are managed by the platform security profile",
	devices: "host devices cannot be mapped",
	pid: "sharing the host pid namespace is forbidden",
	ipc: "sharing the host ipc namespace is forbidden",
	extra_hosts: "extra_hosts entries cannot be applied",
	dns: "custom DNS servers cannot be applied",
	ulimits: "ulimits cannot be applied by the runtime",
	shm_size: "shared memory sizing cannot be applied",
	tmpfs: "tmpfs mounts cannot be applied",
	security_opt: "security options are managed by the platform security profile",
	read_only: "the root filesystem mode is managed by the platform security profile",
	labels: "container labels would be dropped, and routing labels are not honoured",
	container_name: "fixed container names are not supported, services are addressed by service name",
	hostname: "custom hostnames cannot be applied",
	deploy: "swarm deploy settings cannot be applied",
	mem_limit: "use the platform resource settings instead of compose limits",
	cpus: "use the platform resource settings instead of compose limits",
	pids_limit: "pid limits are managed by the platform",
	sysctls: "sysctls cannot be applied",
	links: "legacy links are not supported, services reach each other by service name",
	profiles: "compose profiles cannot be honoured",
	configs: "compose configs need bind-mounted files",
	secrets: "compose secrets need bind-mounted files",
	group_add: "supplementary groups cannot be applied",
	runtime: "custom container runtimes cannot be selected",
};

/**
 * Keys a user's compose file may carry that are dropped with a warning instead of blocking the stack:
 * they do not widen what the container can reach, and the platform applies its own stricter setting.
 */
const SOFT_KEYS = new Set([
	"labels",
	"container_name",
	"hostname",
	"deploy",
	"mem_limit",
	"cpus",
	"pids_limit",
	"links",
	"networks",
	"dns",
	"extra_hosts",
	"ulimits",
	"shm_size",
	"tmpfs",
	"read_only",
	"cap_drop",
]);

export type KeyIssue = { key: string; reason: string; severity: "error" | "warning" };

/** Every service key that is neither supported nor ignorable. A template stops at the first; a stack reports all. */
export function serviceKeyIssues(def: Dict, composeMode: boolean): KeyIssue[] {
	const out: KeyIssue[] = [];
	for (const key of Object.keys(def)) {
		if (SUPPORTED_KEYS.has(key) || IGNORED_KEYS.has(key)) continue;
		if (key === "privileged" && def[key] === false) continue;
		// Build is mapped to a git source by the stack importer; extension fields (x-*) are no-ops by definition.
		if (composeMode && (key === "build" || key.startsWith("x-"))) continue;
		out.push({
			key,
			reason: UNSUPPORTED_REASONS[key] ?? "this compose option is not supported",
			severity: composeMode && SOFT_KEYS.has(key) ? "warning" : "error",
		});
	}
	return out;
}

export function envToEntries(
	ctx: Context,
	service: string,
	raw: unknown,
): Array<{ key: string; value: Resolved }> {
	const entries: Array<[string, unknown]> = [];
	if (Array.isArray(raw)) {
		for (const item of raw) {
			const line = String(item);
			const eq = line.indexOf("=");
			entries.push(eq === -1 ? [line, null] : [line.slice(0, eq), line.slice(eq + 1)]);
		}
	} else if (isDict(raw)) {
		entries.push(...Object.entries(raw));
	} else if (raw !== undefined) {
		unsupported(ctx, `${service}.environment`, "must be a list or a map");
	}
	const out: Array<{ key: string; value: Resolved }> = [];
	for (const [key, value] of entries) {
		if (!ENV_KEY_RE.test(key))
			unsupported(ctx, `${service}.environment`, `invalid variable name "${key}"`);
		if (value === null || value === undefined) {
			const passthrough = ctx.envLookup(key);
			if (passthrough) out.push({ key, value: passthrough });
			else ctx.notes.push(`${service}: environment variable ${key} has no value and was omitted`);
			continue;
		}
		const r = interpolateOrThrow(ctx, String(value), `${service}.environment.${key}`);
		out.push({ key, value: r });
	}
	return out;
}

export function toArgv(ctx: Context, service: string, field: string, raw: unknown): string[] {
	const where = `${service}.${field}`;
	const items: string[] = [];
	if (typeof raw === "string") {
		const r = interpolateOrThrow(ctx, raw, where);
		if (r.generated) {
			unsupported(
				ctx,
				where,
				"embeds a generated secret in the command line, where it would be stored in plain text",
			);
		}
		try {
			items.push(...splitCommand(rewriteHosts(ctx, null, r.text)));
		} catch (e) {
			throw new TemplateDefinitionError(
				ctx.def.id,
				`${where}: ${e instanceof Error ? e.message : String(e)}`,
			);
		}
	} else if (Array.isArray(raw)) {
		for (const part of raw) {
			const r = interpolateOrThrow(ctx, String(part), where);
			if (r.generated) {
				unsupported(
					ctx,
					where,
					"embeds a generated secret in the command line, where it would be stored in plain text",
				);
			}
			items.push(rewriteHosts(ctx, null, r.text));
		}
	} else {
		unsupported(ctx, where, "must be a string or a list");
	}
	return items;
}

function portNumber(ctx: Context, where: string, raw: string): number {
	if (!/^\d{1,5}$/.test(raw))
		unsupported(ctx, where, `unsupported port "${raw}" (single container ports only)`);
	const n = Number(raw);
	if (n < 1 || n > 65_535) unsupported(ctx, where, `port ${raw} is out of range`);
	return n;
}

export type PortEntry = { container: number; protocol: "tcp" | "udp" };

/**
 * Host publishing is never taken from a file. A template refuses it; a stack keeps the container port
 * (reachable from the other services) and reports that nothing is published on the host.
 */
function hostPortNotPublished(ctx: Context, where: string, what: string): void {
	if (!ctx.compose) {
		unsupported(
			ctx,
			where,
			`publishing host port ${what} is not supported, use a domain or keep the service internal`,
		);
	}
	const reason = `host port mapping ${what} is not published; the container port stays reachable by the other services, add a domain or a published port in the service settings`;
	if (ctx.warnings) ctx.warnings.push({ construct: where, reason });
	else ctx.notes.push(`${where}: ${reason}`);
}

export function parsePorts(ctx: Context, service: string, def: Dict): PortEntry[] {
	const out = new Map<string, PortEntry>();
	const add = (container: number, protocol: string | undefined) => {
		const proto = protocol === "udp" ? "udp" : "tcp";
		out.set(`${container}/${proto}`, { container, protocol: proto });
	};
	for (const raw of Array.isArray(def.expose) ? def.expose : []) {
		const [portPart = "", proto] = String(raw).split("/");
		add(portNumber(ctx, `${service}.expose`, portPart), proto);
	}
	for (const raw of Array.isArray(def.ports) ? def.ports : []) {
		const where = `${service}.ports`;
		if (isDict(raw)) {
			if (raw.published !== undefined) {
				hostPortNotPublished(ctx, where, String(raw.published));
			}
			add(
				portNumber(ctx, where, String(raw.target)),
				typeof raw.protocol === "string" ? raw.protocol : undefined,
			);
			continue;
		}
		const [mapping = "", proto] = String(raw).split("/");
		if (mapping.includes(":")) {
			hostPortNotPublished(ctx, where, String(raw));
			add(portNumber(ctx, where, mapping.split(":").pop() ?? ""), proto);
			continue;
		}
		add(portNumber(ctx, where, mapping), proto);
	}
	return [...out.values()];
}

function volumeSlug(ctx: Context, service: string, raw: string): string {
	const slug = raw
		.toLowerCase()
		.replace(/[_.]/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!SLUG_RE.test(slug)) {
		unsupported(
			ctx,
			`${service}.volumes`,
			`volume name "${raw}" cannot be turned into a valid volume name`,
		);
	}
	return slug;
}

export type VolumeEntry = { name: string; mountPath: string; sizeGiB: number };

export function parseVolumes(
	ctx: Context,
	service: string,
	def: Dict,
	declared: Set<string>,
): VolumeEntry[] {
	const out: VolumeEntry[] = [];
	const where = `${service}.volumes`;
	for (const raw of Array.isArray(def.volumes) ? def.volumes : []) {
		let source: string;
		let target: string;
		if (isDict(raw)) {
			if (raw.type !== "volume")
				unsupported(
					ctx,
					where,
					`mount type "${String(raw.type)}" is not supported (named volumes only)`,
				);
			source = String(raw.source ?? "");
			target = String(raw.target ?? "");
		} else {
			const parts = interpolateOrThrow(ctx, String(raw), where).text.split(":");
			if (parts.length === 1) {
				source = "";
				target = parts[0] ?? "";
			} else {
				source = parts[0] ?? "";
				target = parts[1] ?? "";
				if (parts[2]?.split(",").includes("ro")) {
					ctx.notes.push(
						`${service}: volume ${source} mounted read-only in the template, it is mounted read-write here`,
					);
				}
			}
		}
		if (source.includes("docker.sock") || target.includes("docker.sock")) {
			unsupported(ctx, where, "mounting the Docker socket is forbidden");
		}
		if (/^([./~]|[A-Za-z]:\\)/.test(source)) {
			unsupported(
				ctx,
				where,
				`bind mount "${String(isDict(raw) ? source : raw)}" is not allowed (named volumes only)`,
			);
		}
		if (source !== "" && !declared.has(source)) {
			unsupported(ctx, where, `volume "${source}" is not declared in the top-level volumes`);
		}
		const name = volumeSlug(
			ctx,
			service,
			source === ""
				? `data-${target.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")}`.slice(0, 48)
				: source,
		);
		if (out.some((v) => v.name === name))
			unsupported(ctx, where, `volume "${name}" is mounted twice in one service`);
		const owner = ctx.volumeOwners.get(source === "" ? `${service}:${name}` : source);
		if (owner && owner !== service) {
			unsupported(
				ctx,
				where,
				`volume "${source}" is shared between services "${owner}" and "${service}", which needs a shared filesystem`,
			);
		}
		ctx.volumeOwners.set(source === "" ? `${service}:${name}` : source, service);
		out.push({ name, mountPath: target, sizeGiB: 1 });
	}
	return out;
}

function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n));
}

export type CmdHealth = Extract<NonNullable<ServiceSpecInput["health"]>, { type: "cmd" }>;

export function parseHealth(ctx: Context, service: string, raw: unknown): CmdHealth | undefined {
	if (raw === undefined) return undefined;
	const where = `${service}.healthcheck`;
	if (!isDict(raw)) unsupported(ctx, where, "must be a map");
	const hc = raw as Dict;
	if (hc.disable === true) return undefined;
	const test = hc.test;
	let command: string[];
	if (typeof test === "string") {
		command = ["sh", "-c", test];
	} else if (Array.isArray(test) && test.length > 0) {
		const [kind, ...rest] = test.map(String);
		if (kind === "NONE") return undefined;
		if (kind === "CMD") command = rest;
		else if (kind === "CMD-SHELL") command = ["sh", "-c", rest.join(" ")];
		else
			return unsupported(
				ctx,
				where,
				`test must start with CMD, CMD-SHELL or NONE, got "${String(kind)}"`,
			);
	} else {
		return unsupported(ctx, where, "missing test");
	}
	command = command.map((part) => {
		const r = interpolateOrThrow(ctx, part, where);
		if (r.generated) unsupported(ctx, where, "embeds a generated secret in the health command");
		return rewriteHosts(ctx, null, r.text);
	});
	if (command.length === 0 || command.some((c) => c.length > 512)) {
		unsupported(
			ctx,
			where,
			"health command is empty or has an argument longer than 512 characters",
		);
	}
	const seconds = (field: string, min: number, max: number): number | undefined => {
		const v = hc[field];
		if (v === undefined) return undefined;
		try {
			return clamp(parseDurationSeconds(typeof v === "number" ? v : String(v)), min, max);
		} catch (e) {
			throw new TemplateDefinitionError(
				ctx.def.id,
				`${where}.${field}: ${e instanceof Error ? e.message : String(e)}`,
			);
		}
	};
	const out: CmdHealth = { type: "cmd", command };
	const intervalSec = seconds("interval", 1, 300);
	const timeoutSec = seconds("timeout", 1, 60);
	const startPeriodSec = seconds("start_period", 0, 600);
	if (intervalSec !== undefined) out.intervalSec = intervalSec;
	if (timeoutSec !== undefined) out.timeoutSec = timeoutSec;
	if (startPeriodSec !== undefined) out.startPeriodSec = startPeriodSec;
	if (typeof hc.retries === "number") out.retries = clamp(hc.retries, 1, 20);
	return out;
}

export function parseUser(
	ctx: Context,
	service: string,
	raw: unknown,
	image: string,
): { uid: number; gid: number } | undefined {
	if (raw === undefined) return undefined;
	const text = interpolateOrThrow(ctx, String(raw), `${service}.user`).text;
	const m = /^(\d+)(?::(\d+))?$/.exec(text);
	if (!m) {
		// Named users (postgres, node, ...) only resolve through the image's own passwd file.
		const known = imageProfile(image).runAs;
		if (!known) {
			unsupported(
				ctx,
				`${service}.user`,
				`user "${text}" is not numeric and the image has no known uid mapping`,
			);
		}
		return known;
	}
	const uid = Number(m?.[1]);
	const gid = m?.[2] === undefined ? uid : Number(m[2]);
	if (uid === 0 || gid === 0)
		unsupported(
			ctx,
			`${service}.user`,
			"running as root (uid or gid 0) is not allowed by the restricted security profile",
		);
	return { uid, gid };
}

export function parseDependsOn(ctx: Context, service: string, raw: unknown): string[] {
	const names: string[] = [];
	if (Array.isArray(raw)) names.push(...raw.map(String));
	else if (isDict(raw)) {
		for (const [name, cond] of Object.entries(raw)) {
			const condition = isDict(cond) ? cond.condition : undefined;
			if (condition === "service_completed_successfully") {
				unsupported(
					ctx,
					`${service}.depends_on`,
					`waits for "${name}" to run to completion; one-shot init containers are not supported`,
				);
			}
			names.push(name);
		}
	} else if (raw !== undefined) {
		unsupported(ctx, `${service}.depends_on`, "must be a list or a map");
	}
	return names.map((n) => {
		const final = ctx.nameMap.get(n);
		if (!final)
			throw new TemplateDefinitionError(ctx.def.id, `${service} depends on unknown service "${n}"`);
		return final;
	});
}
