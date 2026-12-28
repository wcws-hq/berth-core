import { HOSTNAME_RE } from "./patterns";

/** The free, ready-made address of a new app, and where it came from. */
export interface GeneratedHost {
	host: string;
	/** `base-domain`: the organization's own base domain. `server-address`: the server's public IP on sslip.io. */
	source: "base-domain" | "server-address";
}

/** Longest label we generate; DNS allows 63, and a shorter one keeps the whole host readable. */
const MAX_LABEL = 40;

/** `My App_2` becomes `my-app-2`. Empty when nothing usable is left. */
export function hostLabelOf(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_LABEL)
		.replace(/-+$/, "");
}

/**
 * The address a new app gets without any DNS work. An organization base domain wins, because it is the
 * owner's own choice and a name they control: `<name>.<base domain>`, the same shape templates use. Without
 * one, a server with a public address gets `<name>.<address with dashes>.sslip.io`, which resolves to that
 * address by itself. A server without a public address gets nothing: a made-up address would not work.
 */
export function generatedHost(input: {
	name: string;
	baseDomain: string | null;
	serverAddress: string | null;
}): GeneratedHost | null {
	const label = hostLabelOf(input.name);
	if (label === "") return null;
	const base = input.baseDomain?.trim().toLowerCase() ?? "";
	if (base !== "" && HOSTNAME_RE.test(base)) {
		const host = `${label}.${base}`;
		return HOSTNAME_RE.test(host) ? { host, source: "base-domain" } : null;
	}
	if (input.serverAddress) {
		const host = `${label}.${input.serverAddress.toLowerCase().replace(/[.:]/g, "-")}.sslip.io`;
		return HOSTNAME_RE.test(host) ? { host, source: "server-address" } : null;
	}
	return null;
}
