/**
 * Some request paths carry a secret: the deploy hook token (`/hooks/deploy/<serviceId>/<token>`) and the
 * invitation id (`/invite/<id>`, the page an invited person opens). A path that reaches a log line or an audit
 * entry goes through `redactPath` first, so the secret never leaves the process in a log. Every place that records
 * a request path uses this one function.
 */

const REDACTED = "[redacted]";

/** Percent-decoding as a router does it, done until nothing changes so `%2564` and `%2F` cannot hide a segment. */
function normalize(path: string): string {
	let current = path;
	for (let round = 0; round < 4; round++) {
		const next = current.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
			try {
				return decodeURIComponent(run);
			} catch {
				return run;
			}
		});
		if (next === current) break;
		current = next;
	}
	return current.replace(/\/{2,}/g, "/");
}

/** Everything after the service id of a deploy hook, whatever the trailing slash or extra segments. */
const DEPLOY_HOOK = /^(\/hooks\/deploy\/[^/]+)\/.*$/i;
const INVITE = /^(\/invite)\/.+$/i;

/**
 * The path with its secret removed. A path that carries no secret is returned exactly as it was given. One that does
 * is returned decoded, with the secret part replaced (`/hooks/deploy/<serviceId>/[redacted]`).
 */
export function redactPath(path: string): string {
	const normalized = normalize(path);
	const hook = DEPLOY_HOOK.exec(normalized);
	if (hook?.[1]) return `${hook[1]}/${REDACTED}`;
	const invite = INVITE.exec(normalized);
	if (invite?.[1]) return `${invite[1]}/${REDACTED}`;
	return path;
}
