import { hostname, slug } from "@wcws/shared";

export interface CatalogEntry {
	id: string;
	name: string;
	description: string;
	version: string;
	tags: readonly string[];
	logo: string | null;
}

export interface TagCount {
	tag: string;
	count: number;
}

/** Name, id, description and tag search, narrowed to one tag when given. Case-insensitive. */
export function filterTemplates<T extends CatalogEntry>(
	templates: readonly T[],
	query: string,
	tag: string | null,
): T[] {
	const needle = query.trim().toLowerCase();
	return templates.filter((t) => {
		if (tag && !t.tags.some((x) => x.toLowerCase() === tag.toLowerCase())) return false;
		if (needle === "") return true;
		return (
			t.name.toLowerCase().includes(needle) ||
			t.id.toLowerCase().includes(needle) ||
			t.description.toLowerCase().includes(needle) ||
			t.tags.some((x) => x.toLowerCase().includes(needle))
		);
	});
}

/** Most used tags first, ties alphabetical; generic marketing tags that match everything are dropped. */
export function tagCounts(templates: readonly CatalogEntry[], limit: number): TagCount[] {
	const counts = new Map<string, number>();
	for (const t of templates) {
		for (const tag of new Set(t.tags.map((x) => x.toLowerCase()))) {
			counts.set(tag, (counts.get(tag) ?? 0) + 1);
		}
	}
	return [...counts.entries()]
		.map(([tag, count]) => ({ tag, count }))
		.filter((t) => t.tag !== "self-hosted" && t.tag !== "open-source")
		.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
		.slice(0, limit);
}

/** One or two letters for templates without a logo. */
export function monogram(name: string): string {
	const words = name
		.trim()
		.split(/[\s\-_.]+/)
		.filter((w) => /[A-Za-z0-9]/.test(w));
	const first = words[0]?.[0];
	if (!first) return "?";
	const second = words.length > 1 ? words[1]?.[0] : words[0]?.[1];
	return `${first}${second ?? ""}`.toUpperCase();
}

export interface DomainSlot {
	key: string;
	service: string;
	port: number;
	defaultHost: string;
}

export interface DeployFormValues {
	projectId: string;
	environmentId: string;
	nodeId: string;
	baseDomain: string;
	/** When off, hostnames are generated from the base domain. */
	customHosts: boolean;
	hosts: Readonly<Record<string, string>>;
	namePrefix: string;
}

export type DeployFormErrors = Partial<
	Record<"projectId" | "environmentId" | "nodeId" | "baseDomain" | "namePrefix", string>
> &
	Record<string, string | undefined>;

export function validateDeployForm(
	values: DeployFormValues,
	slots: readonly DomainSlot[],
): DeployFormErrors {
	const errors: DeployFormErrors = {};
	if (values.projectId === "") errors.projectId = "Pick a project.";
	if (values.environmentId === "") errors.environmentId = "Pick an environment.";
	if (values.nodeId === "") errors.nodeId = "Pick a server or cluster.";

	const base = values.baseDomain.trim();
	if (!values.customHosts && base !== "" && !hostname.safeParse(base).success) {
		errors.baseDomain = "Enter a valid domain, for example apps.example.com.";
	}
	const prefix = values.namePrefix.trim();
	if (prefix !== "" && !slug.safeParse(prefix).success) {
		errors.namePrefix = "Lowercase letters, digits and dashes only.";
	}
	if (values.customHosts) {
		for (const slot of slots) {
			const host = (values.hosts[slot.key] ?? "").trim();
			if (host !== "" && !hostname.safeParse(host).success) {
				errors[`host:${slot.key}`] = "Enter a valid hostname.";
			}
		}
	}
	return errors;
}

export interface DeployRequest {
	templateId: string;
	environmentId: string;
	nodeId: string;
	baseDomain?: string;
	domains: Record<string, string>;
	namePrefix?: string;
	idempotencyKey: string;
}

/** The API input; empty fields are left out so the server defaults (org base domain, generated hosts) apply. */
export function buildDeployRequest(
	templateId: string,
	values: DeployFormValues,
	idempotencyKey: string,
): DeployRequest {
	const base = values.baseDomain.trim().toLowerCase();
	const prefix = values.namePrefix.trim();
	const domains: Record<string, string> = {};
	if (values.customHosts) {
		for (const [key, host] of Object.entries(values.hosts)) {
			const trimmed = host.trim().toLowerCase();
			if (trimmed !== "") domains[key] = trimmed;
		}
	}
	return {
		templateId,
		environmentId: values.environmentId,
		nodeId: values.nodeId,
		...(!values.customHosts && base !== "" ? { baseDomain: base } : {}),
		domains,
		...(prefix !== "" ? { namePrefix: prefix } : {}),
		idempotencyKey,
	};
}

/** Everything that changes what the server would create; a new signature needs a new idempotency key. */
export function requestSignature(request: Omit<DeployRequest, "idempotencyKey">): string {
	return JSON.stringify([
		request.templateId,
		request.environmentId,
		request.nodeId,
		request.baseDomain ?? null,
		Object.entries(request.domains).sort(([a], [b]) => a.localeCompare(b)),
		request.namePrefix ?? null,
	]);
}

function newIdempotencyKey(random: () => string = () => crypto.randomUUID()): string {
	return `web.${random()}`;
}

export interface AttemptKeys {
	current: { signature: string; key: string } | null;
}

/**
 * Same inputs keep the same key, so a double click or a retry after a dropped response cannot
 * create the services twice; changed inputs get a new key, because the server rejects a key
 * reused for a different request.
 */
export function keyForAttempt(
	state: AttemptKeys,
	signature: string,
	make: () => string = newIdempotencyKey,
): string {
	if (state.current && state.current.signature === signature) return state.current.key;
	const key = make();
	state.current = { signature, key };
	return key;
}
