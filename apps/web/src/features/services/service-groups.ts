import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";

export type ServiceItem = inferRouterOutputs<AppRouter>["service"]["list"]["items"][number];

export interface ServiceGroups {
	apps: ServiceItem[];
	databases: ServiceItem[];
}

/** Apps and databases of a list, each in alphabetical order so a row stays where you left it. */
export function groupServices(items: readonly ServiceItem[]): ServiceGroups {
	const byName = (a: ServiceItem, b: ServiceItem) => a.name.localeCompare(b.name);
	return {
		apps: items.filter((s) => s.kind !== "database").sort(byName),
		databases: items.filter((s) => s.kind === "database").sort(byName),
	};
}

/** `acme/shop@main` for a repository, the image name, or `Uploaded archive`. The host is left out: it is noise. */
export function shortSource(source: ServiceItem["source"]): string {
	if (source.type === "image") return source.image;
	if (source.type === "upload") return "Uploaded archive";
	const path = source.repoUrl
		.replace(/^https?:\/\/[^/]+\//, "")
		.replace(/\.git$/, "")
		.replace(/\/+$/, "");
	return `${path}@${source.ref}`;
}

/** The version a database image runs: `mysql:8.4.13` gives `8.4.13`. Null when the image has no tag. */
export function databaseVersion(source: ServiceItem["source"]): string | null {
	if (source.type !== "image") return null;
	const tag = source.image.split("/").pop()?.split(":")[1];
	return tag ?? null;
}

/** The address a person opens for a domain of an app. */
export const siteHref = (host: string): string => `https://${host}`;
