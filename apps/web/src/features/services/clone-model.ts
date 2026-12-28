import { slug } from "@wcws/shared";

const MAX_NAME = 48;

interface DomainClashLike {
	from: string;
	to: string;
	certificateDropped: boolean;
}

export interface CloneOutcome {
	name: string;
	domainClashes: readonly DomainClashLike[];
	missingSecrets: readonly string[];
	publishedPortsDropped: number;
}

/** `web` -> `web-copy`, then `web-copy-2`, ... the first name nobody in the target environment has. */
export function suggestCopyName(name: string, taken: Iterable<string>): string {
	const used = new Set(taken);
	for (let attempt = 1; attempt < 1000; attempt++) {
		const suffix = attempt === 1 ? "-copy" : `-copy-${attempt}`;
		const candidate = `${name.slice(0, MAX_NAME - suffix.length).replace(/-+$/, "")}${suffix}`;
		if (!used.has(candidate)) return candidate;
	}
	return `${name.slice(0, MAX_NAME - 5)}-copy`;
}

/** Same rule as the server (`slug`), checked before the request. */
export function cloneNameError(name: string, taken: Iterable<string>): string | null {
	if (name.trim() === "") return "Give the copy a name.";
	if (!slug.safeParse(name).success) {
		return "Use lowercase letters, digits and dashes, 1 to 48 characters.";
	}
	for (const t of taken) if (t === name) return "A service with this name already exists there.";
	return null;
}

export interface CloneNotice {
	/** One short sentence per thing the user has to know about the copy. */
	lines: string[];
	/** The copy cannot be deployed until these secrets exist in its environment. */
	needsSecrets: boolean;
}

/** What differs from the original, in the order a person would act on it. Empty lines mean a plain copy. */
export function cloneNotice(outcome: CloneOutcome): CloneNotice {
	const lines: string[] = [];
	for (const c of outcome.domainClashes) {
		lines.push(
			`${c.from} is already in use, so the copy uses ${c.to}.${c.certificateDropped ? " Its custom certificate was not attached, because it was issued for the old name." : ""}`,
		);
	}
	if (outcome.missingSecrets.length > 0) {
		lines.push(
			`Create ${outcome.missingSecrets.length === 1 ? "this secret" : "these secrets"} in the new environment before deploying: ${outcome.missingSecrets.join(", ")}.`,
		);
	}
	if (outcome.publishedPortsDropped > 0) {
		lines.push(
			`${outcome.publishedPortsDropped} published host port${outcome.publishedPortsDropped === 1 ? " was" : "s were"} not copied: a host port can belong to one service only.`,
		);
	}
	return { lines, needsSecrets: outcome.missingSecrets.length > 0 };
}

export interface EnvironmentCloneSummary {
	services: number;
	/** Services that need something from the user, with their notices. */
	attention: { name: string; lines: string[] }[];
	/** Every distinct secret name that is missing in the new environment. */
	missingSecrets: string[];
	renamedDomains: number;
}

export function summarizeEnvironmentClone(
	services: readonly CloneOutcome[],
): EnvironmentCloneSummary {
	const attention: EnvironmentCloneSummary["attention"] = [];
	const missing = new Set<string>();
	let renamedDomains = 0;
	for (const s of services) {
		renamedDomains += s.domainClashes.length;
		for (const n of s.missingSecrets) missing.add(n);
		const { lines } = cloneNotice(s);
		if (lines.length > 0) attention.push({ name: s.name, lines });
	}
	return {
		services: services.length,
		attention,
		missingSecrets: [...missing].sort(),
		renamedDomains,
	};
}
