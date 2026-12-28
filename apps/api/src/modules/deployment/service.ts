import { deployment, environment, project, service, serviceRevision, user } from "@wcws/db";
import type { DeploymentStatus } from "@wcws/shared";
import { iso } from "../../util";

export type DeploymentJoin = {
	d: typeof deployment.$inferSelect;
	serviceName: string;
	environmentId: string;
	environmentName: string;
	projectId: string;
	projectName: string;
	revisionNumber: number;
	triggeredByName: string | null;
};

/** The columns every deployment listing needs, joined once. */
export const deploymentSelection = {
	d: deployment,
	serviceName: service.name,
	environmentId: environment.id,
	environmentName: environment.name,
	projectId: project.id,
	projectName: project.name,
	revisionNumber: serviceRevision.number,
	triggeredByName: user.name,
} as const;

export function toDeploymentDto(r: DeploymentJoin) {
	const { d } = r;
	const finished = d.finishedAt ?? null;
	return {
		id: d.id,
		serviceId: d.serviceId,
		serviceName: r.serviceName,
		environmentId: r.environmentId,
		environmentName: r.environmentName,
		projectId: r.projectId,
		projectName: r.projectName,
		revisionId: d.revisionId,
		revision: r.revisionNumber,
		status: d.status as DeploymentStatus,
		trigger: d.trigger,
		triggeredBy: d.triggeredBy,
		triggeredByName: r.triggeredByName,
		nodeId: d.nodeId,
		image: d.image,
		commitSha: d.commitSha,
		commitMessage: d.commitMessage,
		error: d.error,
		queuedAt: iso(d.queuedAt),
		startedAt: d.startedAt ? iso(d.startedAt) : null,
		finishedAt: finished ? iso(finished) : null,
		durationMs: d.startedAt && finished ? finished.getTime() - d.startedAt.getTime() : null,
	};
}
