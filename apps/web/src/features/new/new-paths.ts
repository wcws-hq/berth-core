export type NewKind = "chooser" | "git" | "image" | "database" | "template";

/** Where a project page points a New button: the project and environment to preselect. */
interface PathTarget {
	projectId?: string | undefined;
	environmentId?: string | undefined;
}

/** The address of a step of the guided flow, with the project and environment to preselect when known. */
export function newPath(kind: NewKind, target?: PathTarget): string {
	if (kind === "template") return "/templates";
	const base = kind === "chooser" ? "/new" : `/new/${kind}`;
	const query = new URLSearchParams();
	if (target?.projectId) query.set("project", target.projectId);
	if (target?.environmentId) query.set("env", target.environmentId);
	const text = query.toString();
	return text === "" ? base : `${base}?${text}`;
}

/** The progress page of a deployment the flow started. */
export function progressPath(serviceId: string, deploymentId?: string): string {
	const base = `/new/progress/${serviceId}`;
	return deploymentId ? `${base}?deployment=${encodeURIComponent(deploymentId)}` : base;
}
