import type { ServiceSpecInput } from "@wcws/shared";
import type { RandomSource } from "./helpers";

export type InstantiateOptions = {
	projectSlug: string;
	nodeId: string;
	/** Parent domain for generated hostnames. Defaults to `localhost`. */
	baseDomain?: string;
	/**
	 * Explicit hostnames. Keys are a template variable that holds a domain, `service` (when it has
	 * exactly one domain) or `service:port`.
	 */
	domains?: Record<string, string>;
	/** Source of random bytes; defaults to OS randomness. Inject a seeded source in tests. */
	random?: RandomSource;
	/** Clock for `${timestamp}` helpers. */
	now?: () => Date;
	/** Prefix for service names so one template can be deployed twice in an environment. */
	namePrefix?: string;
};

export type InstantiatedService = {
	name: string;
	spec: ServiceSpecInput;
	/** Names of services that should be running (and healthy, when they define a health check) first. */
	dependsOn: string[];
};

export type InstantiatedTemplate = {
	services: InstantiatedService[];
	generatedSecrets: Array<{ name: string; value: string }>;
	notes: string[];
};

export type TemplateSource = { id: string; compose: string; toml: string };
