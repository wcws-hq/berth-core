import { generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import {
	COMMAND_TTL_MS,
	canonicalize,
	newId,
	type Op,
	type SignedCommand,
	SignedCommandSchema,
	type UnsignedCommand,
} from "@wcws/shared";

export class CommandVerificationError extends Error {
	constructor(
		readonly reason:
			| "malformed"
			| "wrong_agent"
			| "expired"
			| "not_yet_valid"
			| "bad_signature"
			| "replay",
		message: string,
	) {
		super(message);
		this.name = "CommandVerificationError";
	}
}

const CLOCK_SKEW_MS = 30_000;

export function generateSigningKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	return {
		publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	};
}

export function buildCommand(agentId: string, op: Op, now: number = Date.now()): UnsignedCommand {
	return {
		v: 1,
		id: newId("cmd"),
		agentId,
		issuedAt: now,
		expiresAt: now + COMMAND_TTL_MS,
		nonce: randomBytes(24).toString("base64url"),
		op,
	};
}

export function signCommand(cmd: UnsignedCommand, privateKeyPem: string): SignedCommand {
	const sig = sign(null, Buffer.from(canonicalize(cmd)), privateKeyPem).toString("base64url");
	return { ...cmd, sig };
}

/** Remembers nonces until their command would have expired anyway. */
export class ReplayGuard {
	private readonly seen = new Map<string, number>();

	constructor(private readonly maxEntries = 10_000) {}

	check(nonce: string, expiresAt: number, now: number): boolean {
		for (const [n, exp] of this.seen) {
			if (exp >= now) break;
			this.seen.delete(n);
		}
		if (this.seen.has(nonce)) return false;
		if (this.seen.size >= this.maxEntries) {
			const oldest = this.seen.keys().next().value;
			if (oldest !== undefined) this.seen.delete(oldest);
		}
		this.seen.set(nonce, expiresAt);
		return true;
	}
}

export function verifyCommand(
	raw: unknown,
	publicKeyPem: string,
	opts: { agentId: string; replay: ReplayGuard; now?: number },
): SignedCommand {
	const parsed = SignedCommandSchema.safeParse(raw);
	if (!parsed.success)
		throw new CommandVerificationError("malformed", "command failed schema validation");
	const cmd = parsed.data;
	const now = opts.now ?? Date.now();
	if (cmd.agentId !== opts.agentId)
		throw new CommandVerificationError("wrong_agent", "command is for another agent");
	if (cmd.expiresAt < now) throw new CommandVerificationError("expired", "command expired");
	if (cmd.issuedAt > now + CLOCK_SKEW_MS)
		throw new CommandVerificationError("not_yet_valid", "command issued in the future");
	if (cmd.expiresAt - cmd.issuedAt > COMMAND_TTL_MS + CLOCK_SKEW_MS) {
		throw new CommandVerificationError("malformed", "command lifetime too long");
	}
	const { sig, ...unsigned } = cmd;
	const ok = verify(
		null,
		Buffer.from(canonicalize(unsigned)),
		publicKeyPem,
		Buffer.from(sig, "base64url"),
	);
	if (!ok) throw new CommandVerificationError("bad_signature", "signature check failed");
	if (!opts.replay.check(cmd.nonce, cmd.expiresAt, now)) {
		throw new CommandVerificationError("replay", "nonce already used");
	}
	return cmd;
}
