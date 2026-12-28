import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { agentIdFromCertificate, certSha256Fingerprint } from "@wcws/crypto";
import { RuntimeKindSchema, VERSION } from "@wcws/shared";
import { z } from "zod";

export const AGENT_VERSION = VERSION;

export const AGENT_FILES = {
	config: "agent.json",
	key: "client.key",
	cert: "client.crt",
	ca: "ca.crt",
	signingPublicKey: "signing.pub",
	workloads: "workloads.json",
	state: "state.json",
} as const;

export function defaultDataDir(): string {
	return process.env.WCWS_DATA_DIR ? resolve(process.env.WCWS_DATA_DIR) : resolve("data");
}

export function agentDir(dataDir: string): string {
	return join(dataDir, "agent");
}

const PolicyContextSchema = z.object({
	allowedRegistries: z.array(z.string().min(1)).optional(),
	maxReplicas: z.number().int().min(0).optional(),
	allowBaselineProfile: z.boolean().optional(),
	blockLatestTag: z.boolean().optional(),
	/** Node-side limits on published ports. They can only restrict what the organization policy allows. */
	allowPublishedPorts: z.boolean().optional(),
	allowPublishOnAllInterfaces: z.boolean().optional(),
	allowPrivilegedHostPorts: z.boolean().optional(),
});

const AgentConfigSchema = z.object({
	version: z.literal(1),
	agentId: z.string().min(1),
	gatewayUrl: z.url(),
	runtime: RuntimeKindSchema,
	kubeconfigPath: z.string().min(1).optional(),
	kubeContext: z.string().min(1).optional(),
	inCluster: z.boolean().default(false),
	enableBuild: z.boolean().default(false),
	caSha256: z.string().regex(/^[a-f0-9]{64}$/),
	enrolledAt: z.string(),
	/** Local policy overrides, applied on top of the always-on checks. */
	policy: PolicyContextSchema.optional(),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export type AgentIdentity = {
	config: AgentConfig;
	keyPem: string;
	certPem: string;
	caPem: string;
	signingPublicKeyPem: string;
};

export class IdentityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "IdentityError";
	}
}

/** Write via a temp file in the same directory so a crash never leaves a half-written file. */
export async function writeFileAtomic(path: string, data: string, mode: number): Promise<void> {
	const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(tmp, data, { mode, flag: "wx" });
		await rename(tmp, path);
	} catch (e) {
		await unlink(tmp).catch(() => undefined);
		throw e;
	}
}

export async function saveIdentity(dataDir: string, identity: AgentIdentity): Promise<void> {
	const dir = agentDir(dataDir);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	const configPath = join(dir, AGENT_FILES.config);
	if (await exists(configPath)) throw new IdentityError(`Already enrolled: ${configPath} exists.`);
	await writeFileAtomic(join(dir, AGENT_FILES.key), identity.keyPem, 0o600);
	await writeFileAtomic(join(dir, AGENT_FILES.cert), identity.certPem, 0o644);
	await writeFileAtomic(join(dir, AGENT_FILES.ca), identity.caPem, 0o644);
	await writeFileAtomic(
		join(dir, AGENT_FILES.signingPublicKey),
		identity.signingPublicKeyPem,
		0o644,
	);
	// agent.json is written last: its presence means the identity is complete.
	await writeFileAtomic(configPath, `${JSON.stringify(identity.config, null, 2)}\n`, 0o600);
}

export async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (e) {
		if (isNotFound(e)) return false;
		throw e;
	}
}

export function isNotFound(e: unknown): boolean {
	return typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT";
}

async function readRequired(path: string): Promise<string> {
	try {
		return await readFile(path, "utf8");
	} catch (e) {
		if (isNotFound(e)) throw new IdentityError(`Missing ${path}. Run "wcws-agent enroll" first.`);
		throw e;
	}
}

export async function loadIdentity(
	dataDir: string,
	opts: { now?: number; allowExpired?: boolean } = {},
): Promise<AgentIdentity> {
	const now = opts.now ?? Date.now();
	const dir = agentDir(dataDir);
	const keyPath = join(dir, AGENT_FILES.key);
	const rawConfig = await readRequired(join(dir, AGENT_FILES.config));
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(rawConfig);
	} catch {
		throw new IdentityError(`${join(dir, AGENT_FILES.config)} is not valid JSON.`);
	}
	const parsed = AgentConfigSchema.safeParse(parsedJson);
	if (!parsed.success) throw new IdentityError(`${join(dir, AGENT_FILES.config)} is invalid.`);
	const config = parsed.data;

	const keyStat = await stat(keyPath).catch((e: unknown) => {
		if (isNotFound(e))
			throw new IdentityError(`Missing ${keyPath}. Run "wcws-agent enroll" first.`);
		throw e;
	});
	if ((keyStat.mode & 0o077) !== 0) {
		throw new IdentityError(
			`${keyPath} must not be readable by group or others (expected mode 0600).`,
		);
	}
	const keyPem = await readFile(keyPath, "utf8");
	const certPem = await readRequired(join(dir, AGENT_FILES.cert));
	if (!certMatchesKey(certPem, keyPem)) {
		throw new IdentityError("client.crt does not belong to client.key.");
	}
	const caPem = await readRequired(join(dir, AGENT_FILES.ca));
	const signingPublicKeyPem = await readRequired(join(dir, AGENT_FILES.signingPublicKey));

	if (certSha256Fingerprint(caPem) !== config.caSha256) {
		throw new IdentityError("ca.crt does not match the pinned CA fingerprint in agent.json.");
	}
	if (agentIdFromCertificate(certPem) !== config.agentId) {
		throw new IdentityError("client.crt does not carry this agent's id.");
	}
	const expiry = certificateExpiry(certPem);
	if (!opts.allowExpired && expiry.getTime() <= now) {
		throw new IdentityError(
			`The client certificate expired on ${expiry.toISOString()}. Re-enroll this node.`,
		);
	}
	return { config, keyPem, certPem, caPem, signingPublicKeyPem };
}

export function certificateExpiry(certPem: string): Date {
	return new Date(new X509Certificate(certPem).validTo);
}

function certMatchesKey(certPem: string, keyPem: string): boolean {
	try {
		return new X509Certificate(certPem).checkPrivateKey(createPrivateKey(keyPem));
	} catch {
		return false;
	}
}

const AgentStateSchema = z.object({
	pid: z.number().int(),
	connected: z.boolean(),
	/** ISO time of the last connect or disconnect. */
	since: z.string(),
	version: z.string(),
});
export type AgentState = z.infer<typeof AgentStateSchema>;

export async function writeState(dataDir: string, state: AgentState): Promise<void> {
	await writeFileAtomic(
		join(agentDir(dataDir), AGENT_FILES.state),
		`${JSON.stringify(state)}\n`,
		0o600,
	);
}

export async function readState(dataDir: string): Promise<AgentState | null> {
	try {
		const parsed = AgentStateSchema.safeParse(
			JSON.parse(await readFile(join(agentDir(dataDir), AGENT_FILES.state), "utf8")),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}
