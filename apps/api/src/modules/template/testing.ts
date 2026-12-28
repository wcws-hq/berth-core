import { type Database, deployment, service } from "@wcws/db";
import {
	AppError,
	type DeployEngine,
	type DeploymentStatus,
	type DeployTrigger,
	newId,
} from "@wcws/shared";
import { eq } from "drizzle-orm";

export type RecordedDeploy = { serviceId: string; trigger: DeployTrigger };

/**
 * Test double for the deploy module: records what it was asked to do and writes the `deployment` row
 * a real engine would, with a status the test chooses. Only `deploy` and `teardown` are implemented;
 * everything else fails loudly so a test cannot silently depend on behaviour this double does not have.
 */
export class RecordingEngine implements DeployEngine {
	readonly deploys: RecordedDeploy[] = [];
	readonly teardowns: Array<{ serviceId: string; purgeVolumes: boolean }> = [];
	/** Status of the deployment row written for a service. */
	outcome: (serviceId: string) => DeploymentStatus = () => "succeeded";
	/** When set, `deploy` rejects with it instead of queueing. */
	rejectDeploy: AppError | null = null;
	rejectTeardown: AppError | null = null;

	constructor(private readonly db: Database) {}

	async deploy(input: {
		serviceId: string;
		trigger: DeployTrigger;
	}): Promise<{ deploymentId: string }> {
		if (this.rejectDeploy) throw this.rejectDeploy;
		this.deploys.push(input);
		const svc = (
			await this.db.select().from(service).where(eq(service.id, input.serviceId)).limit(1)
		)[0];
		if (!svc?.currentRevisionId) throw new AppError("NOT_FOUND", "Service not found");
		const id = newId("dep");
		await this.db.insert(deployment).values({
			id,
			organizationId: svc.organizationId,
			serviceId: svc.id,
			revisionId: svc.currentRevisionId,
			status: this.outcome(svc.id),
			trigger: input.trigger.type === "template" ? "template" : "manual",
			nodeId: svc.nodeId,
		});
		return { deploymentId: id };
	}

	async teardown(serviceId: string, opts: { purgeVolumes: boolean }): Promise<void> {
		if (this.rejectTeardown) throw this.rejectTeardown;
		this.teardowns.push({ serviceId, purgeVolumes: opts.purgeVolumes });
	}

	private unused(what: string): never {
		throw new AppError("INTERNAL", `RecordingEngine does not implement ${what}`);
	}

	async rollback(): Promise<{ deploymentId: string }> {
		return this.unused("rollback");
	}
	async restart(): Promise<void> {
		this.unused("restart");
	}
	async stop(): Promise<void> {
		this.unused("stop");
	}
	async start(): Promise<{ deploymentId: string }> {
		return this.unused("start");
	}
	async cancel(): Promise<void> {
		this.unused("cancel");
	}
	async deployPreview(): Promise<{ deploymentId: string; serviceId: string }> {
		return this.unused("deployPreview");
	}
	async removePreview(): Promise<void> {
		this.unused("removePreview");
	}
}
