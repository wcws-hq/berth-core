const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** Prefixed random identifier, e.g. `svc_k3m9...`. 20 chars of entropy (100 bits). */
export function newId(prefix: string): string {
	const bytes = new Uint8Array(20);
	globalThis.crypto.getRandomValues(bytes);
	let out = "";
	for (const b of bytes) out += ALPHABET[b % 32];
	return `${prefix}_${out}`;
}

export const ID_PREFIX = {
	org: "org",
	project: "prj",
	environment: "env",
	service: "svc",
	revision: "rev",
	deployment: "dep",
	node: "nod",
	secret: "sec",
	certificate: "crt",
	registry: "reg",
	gitProvider: "gpr",
	githubApp: "gha",
	domain: "dom",
	backup: "bkp",
	backupRun: "brn",
	audit: "aud",
	build: "bld",
	command: "cmd",
	stream: "str",
	enroll: "enr",
	role: "rol",
	notificationChannel: "nch",
	notificationRule: "nrl",
	notificationDelivery: "ndl",
	schedule: "sch",
	scheduleRun: "srn",
	composeStack: "stk",
	dnsProvider: "dns",
	ssoProvider: "sso",
	ssoIdentity: "ssi",
	tag: "tag",
	passwordReset: "prs",
	uptimeCheck: "upc",
	uptimeIncident: "upi",
	uptimeMaintenance: "upm",
	statusPage: "stp",
	databaseImport: "dbi",
	importJob: "job",
	databaseDump: "dmp",
} as const;
