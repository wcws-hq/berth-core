import { X509Certificate } from "node:crypto";
import { sha256Hex, signAgentCertificate } from "@wcws/crypto";
import { appendAudit, enrollToken, node } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { type EnrollRequest, type EnrollResponse, newId, type RuntimeKind } from "@wcws/shared";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { Deps } from "../../deps";
import type { Pki } from "./pki";

const log = getLogger("gateway.enroll");

/** Maximum agent certificate lifetime `signAgentCertificate` allows. */
const AGENT_CERT_DAYS = 365;

/** A refusal that is safe to show the caller: `message` goes into the JSON error body. */
export class EnrollRejected extends Error {
	constructor(
		readonly status: 400 | 401,
		message: string,
	) {
		super(message);
		this.name = "EnrollRejected";
	}
}

const INVALID_TOKEN = "Invalid or expired join token.";

export type EnrollContext = {
	deps: Pick<Deps, "db">;
	pki: Pki;
	gatewayUrl: string;
	ip: string;
	now?: Date;
};

/**
 * Exchange a join token and CSR for an agent certificate. Order matters: the token is only
 * looked up (not spent) until the CSR has been verified and signed, then claimed atomically
 * together with the node row, so a malformed CSR never burns a token and two racing enrollments
 * cannot both win.
 */
export async function enrollNode(ctx: EnrollContext, req: EnrollRequest): Promise<EnrollResponse> {
	const { db } = ctx.deps;
	const now = ctx.now ?? new Date();
	const tokenHash = sha256Hex(req.secret);
	const token = (
		await db
			.select()
			.from(enrollToken)
			.where(
				and(
					eq(enrollToken.tokenHash, tokenHash),
					isNull(enrollToken.usedAt),
					gt(enrollToken.expiresAt, now),
				),
			)
			.limit(1)
	)[0];
	if (!token) throw new EnrollRejected(401, INVALID_TOKEN);
	if (token.runtime !== req.runtime) {
		throw new EnrollRejected(
			400,
			`This join token is for a ${token.runtime} node, not ${req.runtime}.`,
		);
	}

	const nodeId = newId("nod");
	let certPem: string;
	try {
		certPem = await signAgentCertificate({
			caCertPem: ctx.pki.caCertPem,
			caKeyPem: ctx.pki.caKeyPem,
			csrPem: req.csrPem,
			agentId: nodeId,
			validityDays: AGENT_CERT_DAYS,
		});
	} catch (err) {
		log.warn({ ip: ctx.ip, err }, "rejected an enrollment with an unusable CSR");
		throw new EnrollRejected(400, "The certificate signing request is invalid.");
	}
	const cert = new X509Certificate(certPem);

	await db.transaction(async (tx) => {
		const claimed = await tx
			.update(enrollToken)
			.set({ usedAt: now })
			.where(
				and(
					eq(enrollToken.id, token.id),
					isNull(enrollToken.usedAt),
					gt(enrollToken.expiresAt, now),
				),
			)
			.returning({ id: enrollToken.id });
		if (claimed.length === 0) throw new EnrollRejected(401, INVALID_TOKEN);

		const taken = await tx
			.select({ id: node.id })
			.from(node)
			.where(and(eq(node.organizationId, token.organizationId), eq(node.name, token.name)))
			.limit(1);
		const name = taken.length > 0 ? `${token.name}-${nodeId.slice(-4)}` : token.name;
		await tx.insert(node).values({
			id: nodeId,
			organizationId: token.organizationId,
			name,
			status: "pending",
			runtime: token.runtime as RuntimeKind,
			hostname: req.hostname,
			certSerial: cert.serialNumber,
			certFingerprint: sha256Hex(cert.raw),
			certExpiresAt: new Date(cert.validTo),
			createdBy: token.createdBy,
		});
		await tx.update(enrollToken).set({ usedByNodeId: nodeId }).where(eq(enrollToken.id, token.id));
		await appendAudit(tx, {
			organizationId: token.organizationId,
			actorType: "agent",
			actorId: nodeId,
			action: "node.enroll",
			resourceType: "node",
			resourceId: nodeId,
			resourceName: name,
			metadata: { runtime: token.runtime, hostname: req.hostname, tokenId: token.id },
			ip: ctx.ip,
		});
	});
	log.info({ nodeId, runtime: token.runtime, ip: ctx.ip }, "node enrolled");

	return {
		agentId: nodeId,
		certPem,
		caPem: ctx.pki.caCertPem,
		commandSigningPublicKeyPem: ctx.pki.signingPublicKeyPem,
		gatewayUrl: ctx.gatewayUrl,
	};
}
