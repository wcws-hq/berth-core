import type { Keyring } from "@wcws/crypto";
import { ReplayGuard, randomToken } from "@wcws/crypto";
import { z } from "zod";

/** How long a person has to finish the GitHub pages. */
const STATE_TTL_MS = 15 * 60 * 1000;
const STATE_AAD = "github_app.state";

/** The link was forged, expired, already used, or meant for another step. */
export class InvalidStateError extends Error {
	constructor() {
		super("This link is invalid or has expired. Start again.");
		this.name = "InvalidStateError";
	}
}

const Payload = z.object({
	/** `manifest`: back from creating the app. `install`: back from installing it. */
	p: z.enum(["manifest", "install"]),
	/** Organization and user the flow belongs to. */
	o: z.string().min(1),
	u: z.string().min(1),
	/** Row id of the app: reserved up front for `manifest` (it is part of the webhook address), existing for `install`. */
	a: z.string().min(1),
	n: z.string().min(1),
	e: z.number().int(),
});
type StatePurpose = z.infer<typeof Payload>["p"];
export type FlowState = {
	purpose: StatePurpose;
	organizationId: string;
	userId: string;
	githubAppId: string;
};

/** Nonces already spent. Held in memory: a restart inside the 15 minute window still needs the signed-in session. */
const spent = new ReplayGuard();

/**
 * The state is sealed with the instance keyring (AES-GCM, authenticated), so it cannot be read or forged
 * without the master key. The keyring exposes no raw key for an HMAC; sealing gives the same integrity
 * guarantee and survives restarts and key rotation.
 */
export function issueState(keyring: Keyring, flow: FlowState, nowMs: number = Date.now()): string {
	const payload = {
		p: flow.purpose,
		o: flow.organizationId,
		u: flow.userId,
		a: flow.githubAppId,
		n: randomToken(16),
		e: nowMs + STATE_TTL_MS,
	};
	return Buffer.from(keyring.encrypt(JSON.stringify(payload), STATE_AAD)).toString("base64url");
}

/** Check signature, purpose, expiry and that it has not been used; marks it used. */
export function consumeState(
	keyring: Keyring,
	token: string,
	expected: StatePurpose,
	nowMs: number = Date.now(),
): FlowState {
	if (token.length === 0 || token.length > 2048) throw new InvalidStateError();
	let payload: z.infer<typeof Payload>;
	try {
		const raw = keyring.decrypt(Buffer.from(token, "base64url").toString("utf8"), STATE_AAD);
		payload = Payload.parse(JSON.parse(raw));
	} catch {
		throw new InvalidStateError();
	}
	if (payload.p !== expected || payload.e < nowMs) throw new InvalidStateError();
	if (!spent.check(payload.n, payload.e, nowMs)) throw new InvalidStateError();
	return {
		purpose: payload.p,
		organizationId: payload.o,
		userId: payload.u,
		githubAppId: payload.a,
	};
}
