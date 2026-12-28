import { createPublicKey, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { type DetailedPeerCertificate, type TLSSocket, connect as tlsConnect } from "node:tls";
import { createCsr } from "@wcws/crypto";
import { getLogger } from "@wcws/logger";
import {
	EnrollRequestSchema,
	type EnrollResponse,
	EnrollResponseSchema,
	JOIN_TOKEN_PREFIX,
	type JoinTokenPayload,
	JoinTokenPayloadSchema,
	type RuntimeKind,
} from "@wcws/shared";
import {
	assertIssuedCertificate,
	CertificateCheckError,
	constantTimeEqualHex,
	sha256Hex,
} from "./certs";
import {
	AGENT_FILES,
	type AgentConfig,
	type AgentIdentity,
	agentDir,
	exists,
	saveIdentity,
} from "./config";
import { postJson, serverMessage } from "./http";
import { type Clock, errorMessage, systemClock } from "./util";

const log = getLogger("agent.enroll");

/** Every message is safe to print to the operator; none contains the join token or its secret. */
export class EnrollmentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EnrollmentError";
	}
}

export function parseJoinToken(token: string): JoinTokenPayload {
	const trimmed = token.trim();
	if (!trimmed.startsWith(JOIN_TOKEN_PREFIX)) {
		throw new EnrollmentError("That is not a Berth join token (wrong prefix).");
	}
	const body = trimmed.slice(JOIN_TOKEN_PREFIX.length);
	if (!/^[A-Za-z0-9_-]+$/.test(body)) throw new EnrollmentError("The join token is malformed.");
	let json: unknown;
	try {
		json = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
	} catch {
		throw new EnrollmentError("The join token is malformed.");
	}
	const parsed = JoinTokenPayloadSchema.safeParse(json);
	if (!parsed.success) throw new EnrollmentError("The join token is malformed.");
	if (new URL(parsed.data.enrollUrl).protocol !== "https:") {
		throw new EnrollmentError("The join token enroll URL must be https.");
	}
	if (!["https:", "wss:"].includes(new URL(parsed.data.gateway).protocol)) {
		throw new EnrollmentError("The join token gateway URL must use TLS.");
	}
	return parsed.data;
}

function chainFromSocket(socket: TLSSocket): Buffer[] {
	const out: Buffer[] = [];
	const seen = new Set<string>();
	let cert: DetailedPeerCertificate | undefined = socket.getPeerCertificate(true);
	while (cert?.raw) {
		const fp = sha256Hex(cert.raw);
		if (seen.has(fp)) break;
		seen.add(fp);
		out.push(cert.raw);
		cert = cert.issuerCertificate;
	}
	return out;
}

function handshakeChain(url: URL, timeoutMs: number): Promise<Buffer[]> {
	return new Promise((resolve, reject) => {
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const socket = tlsConnect({
			host,
			port: Number(url.port) || 443,
			servername: isIP(host) ? undefined : host,
			// Verification is deliberately off for this one probe: the only thing taken from it
			// is a certificate whose SHA-256 equals the pin from the join token.
			rejectUnauthorized: false,
			minVersion: "TLSv1.2",
		});
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new EnrollmentError(`TLS handshake with ${url.host} timed out.`));
		}, timeoutMs);
		socket.once("secureConnect", () => {
			clearTimeout(timer);
			try {
				resolve(chainFromSocket(socket));
			} catch (e) {
				reject(e);
			} finally {
				socket.destroy();
			}
		});
		socket.once("error", (e) => {
			clearTimeout(timer);
			socket.destroy();
			reject(new EnrollmentError(`Could not reach ${url.host}: ${errorMessage(e)}`));
		});
	});
}

function assertValidAt(cert: X509Certificate, now: number, what: string): void {
	if (new Date(cert.validFrom).getTime() > now || new Date(cert.validTo).getTime() < now) {
		throw new EnrollmentError(`The ${what} certificate is not valid at this time.`);
	}
}

/**
 * The pinning step. The join token carries only the SHA-256 of the CA, so the CA itself is
 * taken from the server's handshake chain and trusted only if its hash equals the pin and the
 * server's leaf is signed by it. Returns the CA as PEM.
 */
async function discoverPinnedCa(
	enrollUrl: URL,
	caSha256: string,
	opts: { timeoutMs?: number; clock?: Clock } = {},
): Promise<string> {
	const clock = opts.clock ?? systemClock;
	const chain = await handshakeChain(enrollUrl, opts.timeoutMs ?? 10_000);
	const leafRaw = chain[0];
	if (!leafRaw) throw new EnrollmentError("The server presented no certificate.");

	const caRaw = chain.find((raw) => constantTimeEqualHex(sha256Hex(raw), caSha256));
	if (!caRaw) {
		throw new EnrollmentError(
			"Refusing to enroll: no certificate presented by the server matches the CA fingerprint in the join token.",
		);
	}
	const ca = new X509Certificate(caRaw);
	const leaf = new X509Certificate(leafRaw);
	if (!ca.ca) throw new EnrollmentError("Refusing to enroll: the pinned certificate is not a CA.");
	if (sha256Hex(leafRaw) === sha256Hex(caRaw)) {
		throw new EnrollmentError(
			"Refusing to enroll: the server presented the CA itself as its certificate.",
		);
	}
	if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) {
		throw new EnrollmentError(
			"Refusing to enroll: the server certificate is not signed by the pinned CA.",
		);
	}
	assertValidAt(ca, clock.now(), "CA");
	assertValidAt(leaf, clock.now(), "server");
	return ca.toString();
}

/** Checks everything about the signed response that does not need the network. */
async function verifyEnrollment(
	response: EnrollResponse,
	ctx: { caSha256: string; keyPem: string; now: number },
): Promise<void> {
	try {
		await assertIssuedCertificate({
			certPem: response.certPem,
			caPem: response.caPem,
			agentId: response.agentId,
			keyPem: ctx.keyPem,
			caSha256: ctx.caSha256,
			now: ctx.now,
		});
	} catch (e) {
		if (e instanceof CertificateCheckError) {
			throw new EnrollmentError(`Refusing the enrollment response: ${e.message}`);
		}
		throw e;
	}
	let signingKeyType: string | undefined;
	try {
		signingKeyType = createPublicKey(response.commandSigningPublicKeyPem).asymmetricKeyType;
	} catch {
		signingKeyType = undefined;
	}
	if (signingKeyType !== "ed25519") {
		throw new EnrollmentError(
			"Refusing the enrollment response: the command signing key is not an Ed25519 public key.",
		);
	}
	if (!["https:", "wss:"].includes(new URL(response.gatewayUrl).protocol)) {
		throw new EnrollmentError("Refusing the enrollment response: the gateway URL must use TLS.");
	}
}

type RuntimeChoice = {
	runtime: RuntimeKind;
	kubeconfigPath?: string;
	kubeContext?: string;
	inCluster?: boolean;
};

export type EnrollOptions = RuntimeChoice & {
	token: string;
	dataDir: string;
	enableBuild: boolean;
	clock?: Clock;
	hostname?: string;
	/** Runs before the single-use token is spent, e.g. to prove the runtime is reachable. */
	preflight?: () => Promise<void>;
	timeoutMs?: number;
};

export type EnrollResult = { agentId: string; gatewayUrl: string; certExpiresAt: string };

export async function enroll(opts: EnrollOptions): Promise<EnrollResult> {
	const clock = opts.clock ?? systemClock;
	const timeoutMs = opts.timeoutMs ?? 15_000;
	const token = parseJoinToken(opts.token);
	const enrollUrl = new URL(token.enrollUrl);
	const configPath = join(agentDir(opts.dataDir), AGENT_FILES.config);
	if (await exists(configPath)) {
		throw new EnrollmentError(
			`This node is already enrolled (${configPath}). Remove that directory, or use another --data-dir, to enroll again.`,
		);
	}

	if (opts.preflight) {
		try {
			await opts.preflight();
		} catch (e) {
			throw new EnrollmentError(
				`The ${opts.runtime} runtime is not usable on this node: ${errorMessage(e)}`,
			);
		}
	}

	log.info({ host: enrollUrl.host }, "pinning the control plane CA");
	const caPem = await discoverPinnedCa(enrollUrl, token.caSha256, { timeoutMs, clock });

	const { csrPem, privateKeyPem } = await createCsr("wcws-agent");
	const requestBody = JSON.stringify(
		EnrollRequestSchema.parse({
			secret: token.secret,
			csrPem,
			hostname: opts.hostname ?? osHostname(),
			runtime: opts.runtime,
		}),
	);
	const { status, text } = await postJson(enrollUrl, requestBody, { ca: caPem }, timeoutMs).catch(
		(e: unknown) => {
			throw new EnrollmentError(`Enrollment request failed: ${errorMessage(e)}`);
		},
	);
	if (status < 200 || status >= 300) {
		const detail = serverMessage(text);
		throw new EnrollmentError(
			`The control plane rejected enrollment (HTTP ${status})${detail ? `: ${detail}` : "."}`,
		);
	}
	let responseJson: unknown;
	try {
		responseJson = JSON.parse(text);
	} catch {
		throw new EnrollmentError("The enrollment response is not valid JSON.");
	}
	const parsed = EnrollResponseSchema.safeParse(responseJson);
	if (!parsed.success)
		throw new EnrollmentError("The enrollment response does not match the expected shape.");
	const response = parsed.data;
	await verifyEnrollment(response, {
		caSha256: token.caSha256,
		keyPem: privateKeyPem,
		now: clock.now(),
	});

	const config: AgentConfig = {
		version: 1,
		agentId: response.agentId,
		gatewayUrl: response.gatewayUrl,
		runtime: opts.runtime,
		kubeconfigPath: opts.kubeconfigPath,
		kubeContext: opts.kubeContext,
		inCluster: opts.inCluster ?? false,
		enableBuild: opts.enableBuild,
		caSha256: token.caSha256,
		enrolledAt: new Date(clock.now()).toISOString(),
	};
	const identity: AgentIdentity = {
		config,
		keyPem: privateKeyPem,
		certPem: response.certPem,
		caPem,
		signingPublicKeyPem: response.commandSigningPublicKeyPem,
	};
	await saveIdentity(opts.dataDir, identity);
	log.info({ agentId: response.agentId }, "enrolled");
	return {
		agentId: response.agentId,
		gatewayUrl: response.gatewayUrl,
		certExpiresAt: new Date(new X509Certificate(response.certPem).validTo).toISOString(),
	};
}
