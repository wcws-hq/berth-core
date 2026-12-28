import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";

type Platform = inferRouterOutputs<AppRouter>["platform"];
export type PlatformInfo = Platform["info"];
export type SelfCheck = Platform["selfCheck"];
export type BackupStatus = Platform["backup"]["status"];

/** What only the browser can tell: how this page itself was loaded and whether the server answers it. */
export type BrowserFacts = {
	origin: string;
	secureContext: boolean;
	/** Result of a same-origin request to /readyz: true ok, false failed, null not tried yet. */
	reachable: boolean | null;
};

export type CheckState = "pass" | "fail" | "warn" | "pending";

export type ChecklistItem = {
	id: string;
	title: string;
	state: CheckState;
	detail: string;
	/** The exact command or setting from docs/DEPLOY.md, shown verbatim. */
	command?: string;
};

const DNS_NOTE = "Create an A (and AAAA) record for the name, pointing at the control server.";

function nameDetail(check: SelfCheck["base"]): { state: CheckState; detail: string } {
	if (check.kind === "literal") {
		return {
			state: "warn",
			detail: `${check.host} is an IP address, not a name. HTTPS certificates need a domain name.`,
		};
	}
	if (check.addresses.length > 0)
		return { state: "pass", detail: `${check.host} resolves to ${check.addresses.join(", ")}.` };
	return {
		state: check.error?.includes("loopback") ? "warn" : "fail",
		detail: `${check.host}: ${check.error ?? "does not resolve"}. ${DNS_NOTE}`,
	};
}

/** The HTTPS and domain checklist of docs/DEPLOY.md, each step with its live result where one can be measured. */
export function buildChecklist(
	info: PlatformInfo,
	check: SelfCheck | undefined,
	browser: BrowserFacts,
): ChecklistItem[] {
	const base = check
		? nameDetail(check.base)
		: { state: "pending" as const, detail: "Checking..." };
	const gateway = check
		? nameDetail(check.gateway)
		: { state: "pending" as const, detail: "Checking..." };
	const proxyHttps = check?.request.forwardedProto === "https";
	return [
		{
			id: "dns",
			title: "DNS points the domain at this server",
			...base,
			command: "A control.example.com -> <server IP>",
		},
		{
			id: "firewall",
			title: "Ports 80, 443 and 4443 are open",
			state: "pending",
			detail:
				"80 for the Let's Encrypt challenge, 443 for the UI, 4443 for agents (mutual TLS). Postgres (5432) and the API port (4100) are never published.",
			command: "80/tcp, 443/tcp, 4443/tcp inbound",
		},
		{
			id: "install",
			title: "Installed with a domain and an email",
			state: info.baseUrlHttps ? "pass" : "warn",
			detail: info.baseUrlHttps
				? "The public address is an https URL."
				: "The public address is plain http. Re-run the installer with your domain to get HTTPS from Let's Encrypt.",
			command: "sudo ./install.sh --domain control.example.com --email ops@example.com",
		},
		{
			id: "base-url",
			title: "WCWS_BASE_URL is the https address",
			state: info.baseUrlHttps ? "pass" : "fail",
			detail: `Configured as ${info.baseUrl}. Cookies, HSTS and the Origin check follow this value.`,
			command: "WCWS_BASE_URL=https://control.example.com",
		},
		{
			id: "cookies",
			title: "Session cookies are marked Secure",
			state: !check ? "pending" : info.secureCookies && check.cookies.consistent ? "pass" : "fail",
			detail: info.secureCookies
				? "Cookies carry the Secure flag."
				: "Cookies travel without the Secure flag because the base URL is http.",
		},
		{
			id: "proxy",
			title: "The proxy in front forwards the real client address",
			state: !info.baseUrlHttps
				? "warn"
				: info.trustProxy
					? proxyHttps
						? "pass"
						: "warn"
					: "fail",
			detail: info.trustProxy
				? proxyHttps
					? "This request arrived through a proxy that reported https."
					: "WCWS_TRUST_PROXY is on, but this request did not carry X-Forwarded-Proto: https."
				: "WCWS_TRUST_PROXY is off, so audit and rate-limit records show the proxy's address.",
			command: "WCWS_TRUST_PROXY=true",
		},
		{
			id: "gateway",
			title: "Agents can find the gateway",
			...gateway,
			command: `WCWS_GATEWAY_URL=${info.gatewayUrl}`,
		},
		{
			id: "browser-https",
			title: "This page was loaded over https",
			state: browser.secureContext ? "pass" : info.baseUrlHttps ? "fail" : "warn",
			detail: browser.secureContext
				? "The browser treats this page as a secure context."
				: "The browser loaded this page over plain http.",
		},
		{
			id: "browser-origin",
			title: "The browser address matches the configured base URL",
			state: browser.origin === info.baseUrl ? "pass" : "fail",
			detail:
				browser.origin === info.baseUrl
					? "Both are the same origin."
					: `The browser is on ${browser.origin} but the base URL is ${info.baseUrl}. Requests with another origin are refused by the Origin check.`,
		},
		{
			id: "browser-reach",
			title: "The server answers from the browser",
			state: browser.reachable === null ? "pending" : browser.reachable ? "pass" : "fail",
			detail: "A request from this browser to /readyz, which also checks the database.",
		},
	];
}

/** Disk usage as a share of the volume, or null when the volume size is unknown. */
export function diskUsedRatio(dir: PlatformInfo["dataDir"]): number | null {
	if (dir.totalBytes === null || dir.freeBytes === null || dir.totalBytes <= 0) return null;
	return (dir.totalBytes - dir.freeBytes) / dir.totalBytes;
}

export function formatUptime(sec: number): string {
	const days = Math.floor(sec / 86_400);
	const hours = Math.floor((sec % 86_400) / 3600);
	const minutes = Math.floor((sec % 3600) / 60);
	if (days > 0) return `${days} d ${hours} h`;
	if (hours > 0) return `${hours} h ${minutes} min`;
	return `${minutes} min`;
}

export type BackupBanner = { tone: "ok" | "warn" | "error"; text: string };

/** The one line that says whether a platform backup can be made right now. */
export function backupBanner(status: BackupStatus): BackupBanner {
	if (!status.pgDump.available) return { tone: "error", text: status.pgDump.reason };
	if (status.compatible === false) {
		return {
			tone: "error",
			text: `pg_dump ${status.pgDump.version ?? ""} is older than the database server (version ${status.serverMajor}) and refuses to dump it. Install a matching postgresql-client.`,
		};
	}
	return {
		tone: "ok",
		text: `pg_dump ${status.pgDump.version ?? "is installed"}. Dumps are encrypted before they leave the server.`,
	};
}

/** File name from a Content-Disposition header, or a fallback. Never a path. */
export function downloadName(header: string | null, fallback: string): string {
	const match = /filename="([^"/\\]+)"/.exec(header ?? "");
	return match?.[1] ?? fallback;
}
