/** Mirrors the API's `RegistryHost`: a host with an optional port, no scheme and no path. */
const REGISTRY_HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

export interface RegistryFormValues {
	name: string;
	host: string;
	username: string;
	/** Empty when editing means "keep the stored password". */
	password: string;
}

export type RegistryFormErrors = Partial<Record<keyof RegistryFormValues, string>>;

export function normalizeRegistryHost(host: string): string {
	return host.trim().toLowerCase();
}

/** Loopback registries (localhost:5001, 127.0.0.1:5001, *.localhost) are refused unless org policy allows them. */
export function isLocalRegistryHost(host: string): boolean {
	const bare = normalizeRegistryHost(host).replace(/:\d{1,5}$/, "");
	return (
		bare === "localhost" ||
		bare.endsWith(".localhost") ||
		bare === "0.0.0.0" ||
		/^127(\.\d{1,3}){3}$/.test(bare)
	);
}

export type LocalHostHint = "none" | "blocked" | "allowed" | "unknown";

/**
 * What to tell the user about a loopback host. `allowLocal` is undefined while the policy is
 * unavailable (still loading or no `settings:read`), in which case the hint stays neutral.
 */
export function localHostHint(host: string, allowLocal: boolean | undefined): LocalHostHint {
	if (!isLocalRegistryHost(host)) return "none";
	if (allowLocal === undefined) return "unknown";
	return allowLocal ? "allowed" : "blocked";
}

export function validateRegistryForm(
	values: RegistryFormValues,
	mode: "create" | "edit",
): RegistryFormErrors {
	const errors: RegistryFormErrors = {};
	const name = values.name.trim();
	if (name === "") errors.name = "Give the registry a name.";
	else if (name.length > 64) errors.name = "At most 64 characters.";

	const host = normalizeRegistryHost(values.host);
	if (host === "") errors.host = "Enter the registry host.";
	else if (/^[a-z]+:\/\//.test(host)) errors.host = "Leave out the scheme, for example ghcr.io.";
	else if (host.includes("/")) errors.host = "Leave out the path, for example ghcr.io.";
	else if (!REGISTRY_HOST.test(host))
		errors.host = "Use a host with an optional port, like localhost:5001.";

	if (values.username === "") errors.username = "Enter the username.";
	if (mode === "create" && values.password === "") errors.password = "Enter the password or token.";
	return errors;
}

/** The fields that actually changed, so an edit never re-sends an unchanged password. */
export function registryPatch(
	current: { name: string; host: string; username: string },
	values: RegistryFormValues,
): { name?: string; host?: string; username?: string; password?: string } {
	const name = values.name.trim();
	const host = normalizeRegistryHost(values.host);
	return {
		...(name !== current.name ? { name } : {}),
		...(host !== current.host ? { host } : {}),
		...(values.username !== current.username ? { username: values.username } : {}),
		...(values.password !== "" ? { password: values.password } : {}),
	};
}
