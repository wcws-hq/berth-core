import { effectiveRedirects, type ServiceSpec, type Violation } from "@wcws/shared";

/**
 * Hosts a service may not use. In single-server mode the control plane's own proxy also serves the apps, and the web
 * UI answers on the control plane's host name; an app that claimed that name would take the sign-in page. Domains and
 * redirect sources (a www redirect included) are checked. A wildcard domain does not match its own base name, and the
 * UI route outranks every app route on the proxy, so wildcards are left alone.
 */
export function reservedHostViolations(
	spec: ServiceSpec,
	reservedHosts: readonly string[],
): Violation[] {
	if (reservedHosts.length === 0) return [];
	const reserved = new Set(reservedHosts.map((h) => h.toLowerCase()));
	const out: Violation[] = [];
	for (const [i, d] of spec.domains.entries()) {
		if (d.wildcard === true || !reserved.has(d.host.toLowerCase())) continue;
		out.push({
			code: "DOMAIN_RESERVED",
			severity: "error",
			path: `domains.${i}.host`,
			message: `${d.host} is the address of this control plane, so no service can use it. Use another host name.`,
		});
	}
	for (const rule of effectiveRedirects(spec)) {
		if (!reserved.has(rule.fromHost.toLowerCase())) continue;
		out.push({
			code: "REDIRECT_HOST_RESERVED",
			severity: "error",
			path: rule.origin === "www" ? "wwwRedirect" : `redirects.${rule.origin}.fromHost`,
			message: `${rule.fromHost} is the address of this control plane, so no service can redirect from it.`,
		});
	}
	return out;
}
