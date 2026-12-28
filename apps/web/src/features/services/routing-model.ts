import {
	effectiveRedirects,
	findRedirectLoops,
	K8S_NODEPORT_MAX,
	K8S_NODEPORT_MIN,
	PRIVILEGED_PORT_LIMIT,
	publishConflicts,
	RESERVED_HOST_PORTS,
	type ServiceSpec,
	type WwwRedirect,
} from "@wcws/shared";
import type { CertificateDto } from "@/features/certificates/certificate-model";
import type { FieldIssue } from "./issues";
import type { RedirectRow, SpecForm } from "./spec-form";

const issue = (path: string, message: string): FieldIssue => ({
	path,
	message,
	severity: "error",
	origin: "form",
});

const warning = (path: string, message: string): FieldIssue => ({
	path,
	message,
	severity: "warn",
	origin: "form",
});

/* ------------------------------------------------------------------ redirects */

export const WWW_REDIRECT_OPTIONS: readonly { value: WwwRedirect; label: string }[] = [
	{ value: "none", label: "Off" },
	{ value: "to-www", label: "Bare domain to www" },
	{ value: "to-root", label: "www to bare domain" },
];

/** One line saying what the selected www redirect does. */
export function wwwRedirectNote(mode: WwwRedirect): string {
	if (mode === "to-www") {
		return "For each domain listed with a www. name, visitors of the bare name (example.com) are sent to www.example.com.";
	}
	if (mode === "to-root") {
		return "For each domain listed without www., visitors of the www. name (www.example.com) are sent to example.com.";
	}
	return "Domains are served exactly as listed. Turn this on to send the bare domain to www or the other way round.";
}

/** "301 shop.halloran.supply/old to https://halloran.supply/new, keeping the rest of the path" */
export function redirectSummary(r: RedirectRow): string {
	const from = `${r.fromHost.trim() || "every domain"}${r.fromPath.trim() || ""}`;
	const to = r.toUrl.trim() || "the target";
	return `${r.permanent ? "301" : "302"} ${from} to ${to}${r.preservePath ? ", keeping the rest of the path" : ""}`;
}

/**
 * Cycles among the redirect rules of a parsed spec, using the same expansion and cycle search the
 * control plane runs, so a loop is caught before a preflight round trip.
 */
export function redirectIssues(spec: ServiceSpec): FieldIssue[] {
	const rules = effectiveRedirects(spec);
	const out = new Map<string, FieldIssue>();
	for (const index of findRedirectLoops(rules)) {
		const rule = rules[index];
		if (!rule) continue;
		const path = rule.origin === "www" ? "wwwRedirect" : `redirects.${rule.origin}.toUrl`;
		out.set(
			path,
			issue(
				path,
				rule.origin === "www"
					? "The www redirect and another redirect send visitors in a circle."
					: "This redirect leads back to a rule that redirects here again.",
			),
		);
	}
	return [...out.values()];
}

/* ------------------------------------------------------------------ published ports */

export const BIND_LOOPBACK = "127.0.0.1";
export const BIND_ALL = "0.0.0.0";

/** Message when a Kubernetes node cannot use the host port as a NodePort, else null. */
export function nodePortProblem(hostPort: number): string | null {
	if (hostPort >= K8S_NODEPORT_MIN && hostPort <= K8S_NODEPORT_MAX) return null;
	return `Kubernetes uses the host port as a NodePort, which must be between ${K8S_NODEPORT_MIN} and ${K8S_NODEPORT_MAX}.`;
}

export const NODEPORT_NOTE = `On a Kubernetes cluster the host port becomes a NodePort and must be between ${K8S_NODEPORT_MIN} and ${K8S_NODEPORT_MAX}.`;

/** Reserved host ports and collisions between published entries of the form. */
export function publishIssues(f: SpecForm): FieldIssue[] {
	const out: FieldIssue[] = [];
	const bound: { protocol: string; hostPort: number; bind: string; index: number }[] = [];
	f.ports.forEach((p, i) => {
		if (!p.publish) return;
		const hostPort = Number(p.hostPort);
		if (p.hostPort.trim() === "" || !Number.isInteger(hostPort)) return;
		const at = `ports.${i}.publish.hostPort`;
		const reserved = RESERVED_HOST_PORTS[hostPort];
		if (reserved !== undefined) {
			out.push(issue(at, `Host port ${hostPort} is used by ${reserved} and cannot be published.`));
			return;
		}
		const mine = {
			protocol: p.protocol,
			hostPort,
			bind: p.bindAddress.trim() === "" ? BIND_LOOPBACK : p.bindAddress.trim(),
			index: i,
		};
		const clash = bound.find((b) => publishConflicts(b, mine));
		if (clash) {
			out.push(
				issue(
					at,
					`Host port ${hostPort}/${p.protocol} is already published by port entry ${clash.index + 1}.`,
				),
			);
		}
		bound.push(mine);
	});
	return out;
}

/** Soft notes shown next to a host port the organization policy or the node runtime will probably refuse. */
export function hostPortWarnings(
	hostPort: number,
	opts: { privilegedAllowed: boolean | undefined; kubernetes: boolean },
): FieldIssue[] {
	const at = "";
	const out: FieldIssue[] = [];
	if (!Number.isInteger(hostPort)) return out;
	if (hostPort < PRIVILEGED_PORT_LIMIT && opts.privilegedAllowed === false) {
		out.push(
			warning(
				at,
				`Host port ${hostPort} is below ${PRIVILEGED_PORT_LIMIT}. The organization policy does not allow privileged host ports.`,
			),
		);
	}
	if (opts.kubernetes) {
		const problem = nodePortProblem(hostPort);
		if (problem) out.push(warning(at, problem));
	}
	return out;
}

/* ------------------------------------------------------------------ certificates */

/** Whether one certificate subject (`*.halloran.supply` or a plain name) covers a host. A wildcard covers exactly one label. */
function subjectCovers(subject: string, host: string): boolean {
	const s = subject.toLowerCase();
	const h = host.toLowerCase();
	if (!s.startsWith("*.")) return s === h;
	const rest = s.slice(2);
	const dot = h.indexOf(".");
	return dot > 0 && h.slice(dot + 1) === rest;
}

export function certificateCovers(
	cert: Pick<CertificateDto, "subjects" | "commonName">,
	host: string,
): boolean {
	const names = cert.subjects.length > 0 ? cert.subjects : [cert.commonName ?? ""];
	return names.some((n) => n !== "" && subjectCovers(n, host));
}

/** Warnings for the certificate chosen on a domain: host not covered, expiring, expired. */
export function certificateWarnings(
	cert: Pick<CertificateDto, "subjects" | "commonName" | "status" | "daysLeft" | "name">,
	host: string,
): string[] {
	const out: string[] = [];
	if (host.trim() !== "" && !certificateCovers(cert, host.trim())) {
		out.push(`${cert.name} does not list ${host.trim()}. Browsers will show a certificate error.`);
	}
	if (cert.status === "expired")
		out.push(`${cert.name} has expired. Upload a renewed certificate.`);
	else if (cert.status === "expiring") {
		out.push(`${cert.name} expires in ${Math.max(0, Math.floor(cert.daysLeft))} days.`);
	}
	return out;
}

/** A wildcard domain is a host of the form `*.base`: the toggle and the host field are the same fact. */
export function isWildcardHost(host: string): boolean {
	return host.trim().startsWith("*.");
}

/** Turns a host into its wildcard form (`*.example.com`) or back to the plain name. */
export function withWildcard(host: string, on: boolean): string {
	const plain = host.trim().replace(/^\*\.?/, "");
	return on ? `*.${plain}` : plain;
}

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const INTERNAL_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".test"];
/** The second-level labels that stand for a registry under a country code: example.co.uk, example.com.au. */
const SECOND_LEVEL_LABELS: readonly string[] = ["co", "com", "org", "net", "gov", "edu", "ac"];

/** A name a public DNS record can exist for: dotted labels, not an IP, not a wildcard, not an internal-looking name. */
function isPublicName(host: string): boolean {
	const h = host.trim().toLowerCase();
	if (h === "" || h.includes("*") || h.includes(":") || IPV4_RE.test(h)) return false;
	if (INTERNAL_SUFFIXES.some((s) => h.endsWith(s))) return false;
	const labels = h.split(".");
	return labels.length >= 2 && labels.every((l) => l !== "");
}

/**
 * Whether a host is a registrable domain on its own (example.com, example.co.uk) rather than a subdomain, so that a
 * www redirect is the likely wish. Two labels, or three where the middle one is a registry label and the last is a
 * country code.
 */
export function looksLikeBareDomain(host: string): boolean {
	const h = host.trim().toLowerCase();
	if (!isPublicName(h) || h.startsWith("www.")) return false;
	const labels = h.split(".");
	if (labels.length === 2) return true;
	const [, middle, last] = labels;
	return (
		labels.length === 3 &&
		SECOND_LEVEL_LABELS.includes(middle ?? "") &&
		/^[a-z]{2}$/.test(last ?? "")
	);
}

/** The other name a www redirect covers: www.example.com for example.com and the other way round. Null when there is none. */
export function wwwCounterpart(host: string): string | null {
	const h = host.trim().toLowerCase();
	if (!isPublicName(h)) return null;
	if (!h.startsWith("www.")) return `www.${h}`;
	const bare = h.slice(4);
	return isPublicName(bare) ? bare : null;
}

/** The first listed bare domain while the www redirect points www at it, for the note that says www needs a record too. */
export function wwwNoteHost(hosts: readonly string[], mode: WwwRedirect): string | null {
	if (mode !== "to-root") return null;
	return hosts.map((h) => h.trim()).find((h) => looksLikeBareDomain(h)) ?? null;
}

/** Turns the www redirect on when a bare domain was typed and it is still off. Anything the user chose stays. */
export function suggestedWwwRedirect(host: string, current: WwwRedirect): WwwRedirect {
	return current === "none" && looksLikeBareDomain(host) ? "to-root" : current;
}

/** Words for a domain's certificate source, for the hint under the DNS provider select. */
export function dnsProviderHint(input: {
	wildcard: boolean;
	https: boolean;
	hasProviders: boolean;
	providerId: string;
	certificateId: string;
}): string | null {
	if (!input.hasProviders) {
		return input.wildcard
			? "A wildcard domain needs a DNS provider or a custom certificate. No DNS provider exists yet."
			: "No DNS providers yet. Add one to get certificates through a DNS challenge.";
	}
	if (input.wildcard && input.providerId === "" && input.certificateId === "") {
		return "A wildcard domain needs a DNS provider or a custom certificate.";
	}
	if (input.providerId !== "" && !input.https)
		return "A DNS challenge issues an HTTPS certificate. Turn HTTPS on.";
	return null;
}
