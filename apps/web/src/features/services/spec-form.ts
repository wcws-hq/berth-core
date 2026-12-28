import {
	type DatabaseLinkPart,
	type RestartPolicy,
	type ServiceSpec,
	ServiceSpecSchema,
	type UlimitName,
	type WwwRedirect,
} from "@wcws/shared";
import { configMountIssues } from "./config-files";
import type { DotenvEntry } from "./env-parser";
import { slugify } from "./format";
import { type FieldIssue, pathToString, remapPath } from "./issues";
import { publishIssues, redirectIssues } from "./routing-model";
import {
	defaultScalingForm,
	type ScalingForm,
	scalingFromForm,
	scalingToForm,
} from "./scaling-model";
import { resolveSecretRefs, secretInputIssues } from "./secret-refs";
import { joinCommand, splitCommand } from "./shell-words";

export type SourceType = "image" | "git" | "upload";
export type BuildType = "dockerfile" | "nixpacks" | "static";
export type HealthKind = "none" | "http" | "tcp" | "cmd";
type Protocol = "tcp" | "udp";
export type StrategyType = "recreate" | "rolling" | "bluegreen" | "canary";
export type Capability = ServiceSpec["security"]["capabilitiesAdd"][number];

/** Every row carries a stable id so React keeps focus while rows are added and removed. */
interface Row {
	rid: string;
}
export interface KvRow extends Row {
	key: string;
	value: string;
}
interface SecretRefRow extends Row {
	name: string;
	secretName: string;
	/**
	 * A value waiting to become the environment secret `secretName` when the service is created. Only the guided
	 * flow sets it; a row read from a saved spec never has one. It is never part of the spec.
	 */
	value?: string;
}
export interface DatabaseLinkRow extends Row {
	env: string;
	/** Name of a database service of the same environment. */
	service: string;
	part: DatabaseLinkPart;
}
interface PortRow extends Row {
	container: string;
	protocol: Protocol;
	/** Publish the port on the node (needs the organization policy). */
	publish: boolean;
	hostPort: string;
	/** "" is loopback, the default. */
	bindAddress: string;
}
interface VolumeRow extends Row {
	name: string;
	mountPath: string;
	sizeGiB: string;
}
interface DomainRow extends Row {
	host: string;
	port: string;
	path: string;
	https: boolean;
	/** An uploaded certificate id; "" means automatic (Let's Encrypt). */
	certificateId: string;
	/** The DNS provider that answers the ACME DNS challenge; "" means the HTTP challenge. */
	dnsProviderId: string;
}
export interface RedirectRow extends Row {
	fromHost: string;
	fromPath: string;
	toUrl: string;
	permanent: boolean;
	preservePath: boolean;
}
export interface BasicAuthRow extends Row {
	username: string;
	/** The environment secret that holds the password. "" until derived from the service name. */
	secretName: string;
	/** A password waiting to be stored on save. "" keeps the stored one. Never part of the spec. */
	password: string;
	/** The secret already exists (it came from a saved spec or was written by an earlier save). */
	stored: boolean;
}
export interface ConfigFileRow extends Row {
	name: string;
	/** Plain file: the content. Secret file: new content waiting to be stored on save ("" keeps the stored one). */
	content: string;
	secret: boolean;
	secretName: string;
	stored: boolean;
}
export interface ConfigMountRow extends Row {
	mountPath: string;
	files: ConfigFileRow[];
}
/** One process limit of the Advanced section. Numbers stay text while the user types. */
interface UlimitRow extends Row {
	name: UlimitName;
	soft: string;
	hard: string;
}
interface NetworkRow extends Row {
	name: string;
}

interface HealthForm {
	kind: HealthKind;
	path: string;
	port: string;
	/** One argument per line; no shell parsing. */
	command: string;
	intervalSec: string;
	timeoutSec: string;
	retries: string;
	startPeriodSec: string;
}

/**
 * Editable shape of a ServiceSpec. Numbers stay strings while the user types (so "" and "8" are
 * representable) and are converted by `buildSpec`, which then lets the real `ServiceSpecSchema`
 * decide what is valid. Nothing here re-implements a spec rule.
 */
export interface SpecForm {
	sourceType: SourceType;
	image: string;
	registryId: string;
	repoUrl: string;
	ref: string;
	gitProviderId: string;
	/** The stored archive of an upload source. */
	uploadId: string;
	/** Name of the archive just uploaded, for the review and the suggested service name. Not part of the spec. */
	uploadFilename: string;
	rootDir: string;
	/** One glob per line; empty means every push deploys. */
	watchPaths: string;
	buildType: BuildType;
	dockerfilePath: string;
	/** Multi-stage build target; empty builds the last stage. */
	buildTarget: string;
	publishDir: string;
	buildArgs: KvRow[];
	/** Build arguments filled from environment secrets. Only the secret names are kept. */
	buildArgSecrets: SecretRefRow[];
	nodeId: string;
	replicas: string;
	exposure: "public" | "internal";
	command: string;
	args: string;
	workdir: string;
	env: KvRow[];
	secretEnv: SecretRefRow[];
	databaseLinks: DatabaseLinkRow[];
	ports: PortRow[];
	cpuMillis: string;
	memoryMiB: string;
	volumes: VolumeRow[];
	domains: DomainRow[];
	redirects: RedirectRow[];
	wwwRedirect: WwwRedirect;
	basicAuth: BasicAuthRow[];
	configMounts: ConfigMountRow[];
	health: HealthForm;
	strategy: {
		type: StrategyType;
		canaryPercent: string;
		healthGateSec: string;
		autoRollback: boolean;
		slo: SloForm;
	};
	scaling: ScalingForm;
	security: {
		profile: "restricted" | "baseline";
		runAsUser: string;
		runAsGroup: string;
		readOnlyRootFilesystem: boolean;
		capabilitiesAdd: Capability[];
	};
	ulimits: UlimitRow[];
	restartPolicy: RestartPolicy;
	/** `uid` or `uid:gid`; empty runs as the security section's user and group. */
	user: string;
	hostname: string;
	extraNetworks: NetworkRow[];
	/** The release command as one line with shell-style quoting; empty means none. */
	releaseCommand: string;
	/** Seconds the release command may run; empty means the default. */
	releaseTimeoutSec: string;
	/** Databases are provisioned elsewhere; the descriptor is carried through edits untouched. */
	database: ServiceSpec["database"];
}

let rowCounter = 0;
export const newRid = (): string => `row${++rowCounter}`;

export const newKv = (key = "", value = ""): KvRow => ({ rid: newRid(), key, value });

const defaultHealth: HealthForm = {
	kind: "none",
	path: "/",
	port: "",
	command: "",
	intervalSec: "10",
	timeoutSec: "3",
	retries: "3",
	startPeriodSec: "10",
};

export function defaultSpecForm(nodeId = ""): SpecForm {
	return {
		sourceType: "image",
		image: "",
		registryId: "",
		repoUrl: "",
		ref: "main",
		gitProviderId: "",
		uploadId: "",
		uploadFilename: "",
		rootDir: ".",
		watchPaths: "",
		buildType: "dockerfile",
		dockerfilePath: "Dockerfile",
		buildTarget: "",
		publishDir: ".",
		buildArgs: [],
		buildArgSecrets: [],
		nodeId,
		replicas: "1",
		exposure: "public",
		command: "",
		args: "",
		workdir: "",
		env: [],
		secretEnv: [],
		databaseLinks: [],
		ports: [],
		cpuMillis: "500",
		memoryMiB: "512",
		volumes: [],
		domains: [],
		redirects: [],
		wwwRedirect: "none",
		basicAuth: [],
		configMounts: [],
		health: defaultHealth,
		strategy: {
			type: "rolling",
			canaryPercent: "10",
			healthGateSec: "60",
			autoRollback: true,
			slo: defaultSloForm,
		},
		scaling: defaultScalingForm,
		security: {
			profile: "restricted",
			runAsUser: "10001",
			runAsGroup: "10001",
			readOnlyRootFilesystem: false,
			capabilitiesAdd: [],
		},
		ulimits: [],
		restartPolicy: "unless-stopped",
		user: "",
		hostname: "",
		extraNetworks: [],
		releaseCommand: "",
		releaseTimeoutSec: "",
		database: undefined,
	};
}

const lines = (list: readonly string[] | undefined): string => (list ?? []).join("\n");

type SourceBuild = Extract<ServiceSpec["source"], { type: "git" }>["build"];

/** The build fields of the form for a git or upload source. */
function buildToForm(
	build: SourceBuild,
	base: SpecForm,
): Pick<
	SpecForm,
	"buildType" | "dockerfilePath" | "buildTarget" | "publishDir" | "buildArgs" | "buildArgSecrets"
> {
	return {
		buildType: build.type,
		dockerfilePath: build.type === "dockerfile" ? build.dockerfilePath : base.dockerfilePath,
		buildTarget: build.type === "dockerfile" ? (build.target ?? "") : base.buildTarget,
		publishDir: build.type === "static" ? build.publishDir : base.publishDir,
		buildArgs:
			build.type === "dockerfile" ? Object.entries(build.args).map(([k, v]) => newKv(k, v)) : [],
		buildArgSecrets:
			build.type === "dockerfile"
				? (build.argSecrets ?? []).map((s) => ({
						rid: newRid(),
						name: s.name,
						secretName: s.secretName,
					}))
				: [],
	};
}

function buildInput(f: SpecForm): Record<string, unknown> {
	if (f.buildType === "dockerfile") {
		return {
			type: "dockerfile",
			dockerfilePath: f.dockerfilePath.trim(),
			...(f.buildTarget.trim() ? { target: f.buildTarget.trim() } : {}),
			args: toRecord(f.buildArgs),
			...(f.buildArgSecrets.length > 0
				? {
						argSecrets: f.buildArgSecrets.map((s) => ({
							name: s.name.trim(),
							secretName: s.secretName.trim(),
						})),
					}
				: {}),
		};
	}
	if (f.buildType === "static") return { type: "static", publishDir: f.publishDir.trim() };
	return { type: "nixpacks" };
}

/** Stored spec to editable form. Exact inverse of `buildSpec` for every valid spec. */
export function specToForm(spec: ServiceSpec): SpecForm {
	const base = defaultSpecForm(spec.nodeId);
	// Specs saved before these keys existed may lack them; the form tolerates that.
	const extras: Partial<
		Pick<ServiceSpec, "redirects" | "wwwRedirect" | "basicAuth" | "configMounts" | "databaseLinks">
	> = spec;
	const source =
		spec.source.type === "image"
			? {
					sourceType: "image" as const,
					image: spec.source.image,
					registryId: spec.source.registryId ?? "",
				}
			: spec.source.type === "upload"
				? {
						sourceType: "upload" as const,
						uploadId: spec.source.uploadId,
						rootDir: spec.source.rootDir,
						...buildToForm(spec.source.build, base),
					}
				: {
						sourceType: "git" as const,
						repoUrl: spec.source.repoUrl,
						ref: spec.source.ref,
						gitProviderId: spec.source.gitProviderId ?? "",
						rootDir: spec.source.rootDir,
						watchPaths: lines(spec.source.watchPaths),
						...buildToForm(spec.source.build, base),
					};
	const h = spec.health;
	const health: HealthForm = h
		? {
				kind: h.type,
				path: h.type === "http" ? h.path : defaultHealth.path,
				port: h.type === "cmd" ? "" : String(h.port),
				command: h.type === "cmd" ? lines(h.command) : "",
				intervalSec: String(h.intervalSec),
				timeoutSec: String(h.timeoutSec),
				retries: String(h.retries),
				startPeriodSec: String(h.startPeriodSec),
			}
		: defaultHealth;
	return {
		...base,
		...source,
		replicas: String(spec.replicas),
		exposure: spec.exposure,
		command: lines(spec.command),
		args: lines(spec.args),
		workdir: spec.workdir ?? "",
		env: Object.entries(spec.env).map(([k, v]) => newKv(k, v)),
		secretEnv: spec.secretEnv.map((s) => ({
			rid: newRid(),
			name: s.name,
			secretName: s.secretName,
		})),
		databaseLinks: (extras.databaseLinks ?? []).map((l) => ({
			rid: newRid(),
			env: l.env,
			service: l.service,
			part: l.part,
		})),
		ports: spec.ports.map((p) => ({
			rid: newRid(),
			container: String(p.container),
			protocol: p.protocol,
			publish: p.publish !== undefined,
			hostPort: p.publish ? String(p.publish.hostPort) : "",
			bindAddress: p.publish?.bindAddress ?? "",
		})),
		cpuMillis: String(spec.resources.cpuMillis),
		memoryMiB: String(spec.resources.memoryMiB),
		volumes: spec.volumes.map((v) => ({
			rid: newRid(),
			name: v.name,
			mountPath: v.mountPath,
			sizeGiB: String(v.sizeGiB),
		})),
		domains: spec.domains.map((d) => ({
			rid: newRid(),
			host: d.host,
			port: String(d.port),
			path: d.path,
			https: d.https,
			certificateId: d.certificateId ?? "",
			dnsProviderId: d.dnsProviderId ?? "",
		})),
		redirects: (extras.redirects ?? []).map((r) => ({
			rid: newRid(),
			fromHost: r.fromHost ?? "",
			fromPath: r.fromPath ?? "",
			toUrl: r.toUrl,
			permanent: r.permanent,
			preservePath: r.preservePath,
		})),
		wwwRedirect: extras.wwwRedirect ?? "none",
		basicAuth: (extras.basicAuth?.users ?? []).map((u) => ({
			rid: newRid(),
			username: u.username,
			secretName: u.secretName,
			password: "",
			stored: true,
		})),
		configMounts: (extras.configMounts ?? []).map((m) => ({
			rid: newRid(),
			mountPath: m.mountPath,
			files: m.files.map((f) =>
				"secretName" in f
					? {
							rid: newRid(),
							name: f.name,
							content: "",
							secret: true,
							secretName: f.secretName,
							stored: true,
						}
					: {
							rid: newRid(),
							name: f.name,
							content: f.content,
							secret: false,
							secretName: "",
							stored: false,
						},
			),
		})),
		health,
		strategy: {
			type: spec.strategy.type,
			canaryPercent: String(spec.strategy.canaryPercent),
			healthGateSec: String(spec.strategy.healthGateSec),
			autoRollback: spec.strategy.autoRollback,
			slo: sloToForm(spec.strategy.slo),
		},
		security: {
			profile: spec.security.profile,
			runAsUser: String(spec.security.runAsUser),
			runAsGroup: String(spec.security.runAsGroup),
			readOnlyRootFilesystem: spec.security.readOnlyRootFilesystem,
			capabilitiesAdd: [...spec.security.capabilitiesAdd],
		},
		ulimits: (spec.ulimits ?? []).map((u) => ({
			rid: newRid(),
			name: u.name,
			soft: String(u.soft),
			hard: String(u.hard),
		})),
		restartPolicy: spec.restartPolicy ?? "unless-stopped",
		user: spec.user ?? "",
		hostname: spec.hostname ?? "",
		extraNetworks: (spec.extraNetworks ?? []).map((name) => ({ rid: newRid(), name })),
		releaseCommand: spec.releaseCommand ? joinCommand(spec.releaseCommand) : "",
		releaseTimeoutSec: spec.releaseTimeoutSec === undefined ? "" : String(spec.releaseTimeoutSec),
		scaling: scalingToForm(spec.scaling),
		database: spec.database,
	};
}

/** "" becomes undefined so zod reports a missing value; anything else is parsed (garbage becomes NaN). */
const num = (s: string): number | undefined => (s.trim() === "" ? undefined : Number(s));

/** The traffic policy as text fields. `enabled` off leaves `strategy.slo` out of the spec. */
export type SloForm = {
	enabled: boolean;
	/** Comma separated percentages, for example `5, 25, 50`. */
	steps: string;
	observeSec: string;
	minRequests: string;
	maxErrorRatePct: string;
	maxP95Ms: string;
	maxP95RegressionPct: string;
	onInsufficientTraffic: "extend" | "promote" | "rollback";
	requireHealthy: boolean;
};

export const defaultSloForm: SloForm = {
	enabled: false,
	steps: "5, 25, 50",
	observeSec: "120",
	minRequests: "30",
	maxErrorRatePct: "2",
	maxP95Ms: "",
	maxP95RegressionPct: "",
	onInsufficientTraffic: "extend",
	requireHealthy: true,
};

function sloToForm(slo: NonNullable<ServiceSpec["strategy"]["slo"]> | undefined): SloForm {
	if (!slo) return defaultSloForm;
	return {
		enabled: true,
		steps: slo.steps.join(", "),
		observeSec: String(slo.observeSec),
		minRequests: String(slo.minRequests),
		maxErrorRatePct: String(slo.maxErrorRatePct),
		maxP95Ms: slo.maxP95Ms === undefined ? "" : String(slo.maxP95Ms),
		maxP95RegressionPct:
			slo.maxP95RegressionPct === undefined ? "" : String(slo.maxP95RegressionPct),
		onInsufficientTraffic: slo.onInsufficientTraffic,
		requireHealthy: slo.requireHealthy,
	};
}

/** Optional thresholds left empty stay out of the spec; garbage in a number field reaches zod as NaN and is reported on its field. */
function sloFromForm(f: SloForm) {
	return {
		steps: f.steps
			.split(",")
			.map((s) => s.trim())
			.filter((s) => s !== "")
			.map(Number),
		observeSec: num(f.observeSec),
		minRequests: num(f.minRequests),
		maxErrorRatePct: num(f.maxErrorRatePct),
		...(num(f.maxP95Ms) === undefined ? {} : { maxP95Ms: num(f.maxP95Ms) }),
		...(num(f.maxP95RegressionPct) === undefined
			? {}
			: { maxP95RegressionPct: num(f.maxP95RegressionPct) }),
		onInsufficientTraffic: f.onInsufficientTraffic,
		requireHealthy: f.requireHealthy,
	};
}

const textLines = (s: string): string[] => s.split(/\r?\n/).filter((l) => l.trim() !== "");

const isBlankRow = (r: KvRow): boolean => r.key.trim() === "" && r.value === "";

function toRecord(rows: readonly KvRow[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const r of rows) {
		if (!isBlankRow(r)) out[r.key.trim()] = r.value;
	}
	return out;
}

function healthInput(h: HealthForm): Record<string, unknown> | undefined {
	if (h.kind === "none") return undefined;
	const timing = {
		intervalSec: num(h.intervalSec),
		timeoutSec: num(h.timeoutSec),
		retries: num(h.retries),
		startPeriodSec: num(h.startPeriodSec),
	};
	if (h.kind === "http") return { type: "http", path: h.path, port: num(h.port), ...timing };
	if (h.kind === "tcp") return { type: "tcp", port: num(h.port), ...timing };
	return { type: "cmd", command: textLines(h.command), ...timing };
}

function sourceInput(f: SpecForm): Record<string, unknown> {
	if (f.sourceType === "image") {
		return {
			type: "image",
			image: f.image.trim(),
			...(f.registryId.trim() ? { registryId: f.registryId.trim() } : {}),
		};
	}
	const rootDir = f.rootDir.trim() === "" ? "." : f.rootDir.trim();
	if (f.sourceType === "upload") {
		return { type: "upload", uploadId: f.uploadId.trim(), rootDir, build: buildInput(f) };
	}
	const watchPaths = textLines(f.watchPaths).map((l) => l.trim());
	return {
		type: "git",
		repoUrl: f.repoUrl.trim(),
		ref: f.ref.trim(),
		...(f.gitProviderId.trim() ? { gitProviderId: f.gitProviderId.trim() } : {}),
		rootDir,
		...(watchPaths.length > 0 ? { watchPaths } : {}),
		build: buildInput(f),
	};
}

/** The raw object handed to `ServiceSpecSchema`. */
function formToInput(f: SpecForm): Record<string, unknown> {
	const command = textLines(f.command);
	const args = textLines(f.args);
	const health = healthInput(f.health);
	const release = splitCommand(f.releaseCommand);
	return {
		source: sourceInput(f),
		nodeId: f.nodeId.trim(),
		replicas: num(f.replicas),
		...(command.length > 0 ? { command } : {}),
		...(args.length > 0 ? { args } : {}),
		...(f.workdir.trim() ? { workdir: f.workdir.trim() } : {}),
		env: toRecord(f.env),
		secretEnv: f.secretEnv.map((s) => ({ name: s.name.trim(), secretName: s.secretName.trim() })),
		databaseLinks: f.databaseLinks.map((l) => ({
			env: l.env.trim(),
			service: l.service.trim(),
			part: l.part,
		})),
		ports: f.ports.map((p) => ({
			container: num(p.container),
			protocol: p.protocol,
			...(p.publish
				? {
						publish: {
							hostPort: num(p.hostPort),
							...(p.bindAddress.trim() ? { bindAddress: p.bindAddress.trim() } : {}),
						},
					}
				: {}),
		})),
		resources: { cpuMillis: num(f.cpuMillis), memoryMiB: num(f.memoryMiB) },
		volumes: f.volumes.map((v) => ({
			name: v.name.trim(),
			mountPath: v.mountPath.trim(),
			sizeGiB: num(v.sizeGiB),
		})),
		domains: f.domains.map((d) => ({
			host: d.host.trim(),
			port: num(d.port),
			path: d.path.trim() === "" ? "/" : d.path.trim(),
			https: d.https,
			...(d.https && d.certificateId.trim() ? { certificateId: d.certificateId.trim() } : {}),
			...(d.dnsProviderId.trim() ? { dnsProviderId: d.dnsProviderId.trim() } : {}),
			// A wildcard is a host of the form *.base; the form has no flag that could disagree with it.
			...(d.host.trim().startsWith("*.") ? { wildcard: true as const } : {}),
		})),
		redirects: f.redirects.map((r) => ({
			...(r.fromHost.trim() ? { fromHost: r.fromHost.trim() } : {}),
			...(r.fromPath.trim() ? { fromPath: r.fromPath.trim() } : {}),
			toUrl: r.toUrl.trim(),
			permanent: r.permanent,
			preservePath: r.preservePath,
		})),
		wwwRedirect: f.wwwRedirect,
		...(f.basicAuth.length > 0
			? {
					basicAuth: {
						users: f.basicAuth.map((u) => ({
							username: u.username.trim(),
							secretName: u.secretName.trim(),
						})),
					},
				}
			: {}),
		configMounts: f.configMounts.map((m) => ({
			mountPath: m.mountPath.trim(),
			files: m.files.map((file) =>
				file.secret
					? { name: file.name.trim(), secret: true, secretName: file.secretName.trim() }
					: { name: file.name.trim(), content: file.content },
			),
		})),
		...(health ? { health } : {}),
		strategy: {
			type: f.strategy.type,
			canaryPercent: num(f.strategy.canaryPercent),
			healthGateSec: num(f.strategy.healthGateSec),
			autoRollback: f.strategy.autoRollback,
			...(f.strategy.type === "canary" && f.strategy.slo.enabled
				? { slo: sloFromForm(f.strategy.slo) }
				: {}),
		},
		security: {
			profile: f.security.profile,
			runAsUser: num(f.security.runAsUser),
			runAsGroup: num(f.security.runAsGroup),
			readOnlyRootFilesystem: f.security.readOnlyRootFilesystem,
			allowPrivilegeEscalation: false,
			capabilitiesAdd: f.security.capabilitiesAdd,
		},
		exposure: f.exposure,
		...(f.ulimits.length > 0
			? {
					ulimits: f.ulimits.map((u) => ({ name: u.name, soft: num(u.soft), hard: num(u.hard) })),
				}
			: {}),
		restartPolicy: f.restartPolicy,
		...(f.user.trim() ? { user: f.user.trim() } : {}),
		...(f.hostname.trim() ? { hostname: f.hostname.trim() } : {}),
		...(f.extraNetworks.length > 0
			? { extraNetworks: f.extraNetworks.map((n) => n.name.trim()) }
			: {}),
		...(release.ok && release.argv.length > 0 ? { releaseCommand: release.argv } : {}),
		...(f.releaseTimeoutSec.trim() ? { releaseTimeoutSec: num(f.releaseTimeoutSec) } : {}),
		...(scalingFromForm(f.scaling) ? { scaling: scalingFromForm(f.scaling) } : {}),
		...(f.database ? { database: f.database } : {}),
	};
}

export type BuildResult = { ok: true; spec: ServiceSpec } | { ok: false; issues: FieldIssue[] };

function friendly(code: string, message: string): string {
	if (code === "invalid_type" && /received undefined/.test(message)) return "Required.";
	if (code === "invalid_type" && /expected number/.test(message)) return "Enter a number.";
	if (code === "too_small" && /expected string/.test(message)) return "Required.";
	return message;
}

/** Duplicates that a record or a runtime would silently collapse; zod cannot see them. */
function duplicateIssues(f: SpecForm): FieldIssue[] {
	const out: FieldIssue[] = [];
	const issue = (path: string, message: string): FieldIssue => ({
		path,
		message,
		severity: "error",
		origin: "form",
	});
	const seen = new Set<string>();
	f.env.forEach((r, i) => {
		const k = r.key.trim();
		if (k === "") return;
		if (seen.has(k)) out.push(issue(`env.${i}.key`, `${k} is defined twice.`));
		seen.add(k);
	});
	f.secretEnv.forEach((r, i) => {
		const k = r.name.trim();
		if (k === "") return;
		if (seen.has(k)) out.push(issue(`secretEnv.${i}.name`, `${k} is already set as a variable.`));
		seen.add(k);
	});
	f.databaseLinks.forEach((r, i) => {
		const k = r.env.trim();
		if (k === "") return;
		if (seen.has(k)) {
			out.push(issue(`databaseLinks.${i}.env`, `${k} is already set by a variable or a secret.`));
		}
		seen.add(k);
	});
	return out;
}

/** The release command is text until it is split; text that cannot be split has no argument list to validate. */
function releaseCommandIssues(f: SpecForm): FieldIssue[] {
	const split = splitCommand(f.releaseCommand);
	return split.ok
		? []
		: [{ path: "releaseCommand", message: split.error, severity: "error", origin: "form" }];
}

/**
 * Validate with the real schema and return either the parsed spec or issues keyed to form paths.
 * `serviceName` only feeds the names of environment secrets that new basic auth users and secret
 * config files will be stored under; it never ends up anywhere else in the spec.
 */
export function buildSpec(form: SpecForm, serviceName = ""): BuildResult {
	const f = resolveSecretRefs(form, serviceName);
	const parsed = ServiceSpecSchema.safeParse(formToInput(f));
	const local: FieldIssue[] = [
		...releaseCommandIssues(f),
		...duplicateIssues(f),
		...secretInputIssues(f),
		...configMountIssues(f),
		...publishIssues(f),
		...(parsed.success ? redirectIssues(parsed.data) : []),
	];
	if (parsed.success && local.length === 0) return { ok: true, spec: parsed.data };
	const fromZod: FieldIssue[] = parsed.success
		? []
		: parsed.error.issues.map((i) => ({
				path: remapPath(pathToString(i.path), f, i.code === "invalid_key" ? "key" : "value"),
				message: friendly(i.code, i.message),
				severity: "error" as const,
				origin: "form" as const,
			}));
	// a local rule words the same field better than the schema does; keep one message per field
	const localPaths = new Set(local.map((i) => i.path));
	return {
		ok: false,
		issues: [...fromZod.filter((i) => !localPaths.has(i.path)), ...local],
	};
}

/** Form content without row ids, for dirty checks. */
export function formSignature(f: SpecForm): string {
	return JSON.stringify(f, (key, value: unknown) => (key === "rid" ? undefined : value));
}

/** Add or replace variables from a pasted .env; existing keys keep their position. */
export function mergeEnvRows(rows: readonly KvRow[], entries: readonly DotenvEntry[]): KvRow[] {
	const next = rows.filter((r) => !isBlankRow(r)).map((r) => ({ ...r }));
	for (const e of entries) {
		const at = next.findIndex((r) => r.key.trim() === e.key);
		if (at >= 0) next[at] = { ...(next[at] as KvRow), value: e.value };
		else next.push(newKv(e.key, e.value));
	}
	return next;
}

export function replaceAt<T>(list: readonly T[], index: number, item: T): T[] {
	return list.map((x, i) => (i === index ? item : x));
}

export function removeAt<T>(list: readonly T[], index: number): T[] {
	return list.filter((_, i) => i !== index);
}

/** A starting service name from the image or repository, for example `ghcr.io/acme/storefront-api:2` gives `storefront-api`. */
export function suggestServiceName(
	f: Pick<SpecForm, "sourceType" | "image" | "repoUrl"> & Partial<Pick<SpecForm, "uploadFilename">>,
): string {
	const raw =
		f.sourceType === "image"
			? f.image
			: f.sourceType === "git"
				? f.repoUrl
				: (f.uploadFilename ?? "");
	const last = raw.trim().split("/").filter(Boolean).pop() ?? "";
	const base = last.split(/[:@]/)[0] ?? "";
	return slugify(base.replace(/\.git$/, "").replace(/\.(zip|tar\.gz|tgz)$/i, ""));
}
