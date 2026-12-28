import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { apiErrorToIssues, type FieldIssue, type RecordRows } from "@/features/services/issues";
import { planSecretWrites } from "@/features/services/secret-refs";
import { buildSpec } from "@/features/services/spec-form";
import { useSecretWriter } from "@/features/services/use-secret-writes";
import { type ApiErrorInfo, apiError, useTRPC, useTRPCClient } from "@/lib/trpc";
import {
	appDatabase,
	appName,
	buildGuidedForm,
	type Detection,
	type GuidedContext,
	type GuidedDraft,
} from "./guided-model";
import type { Target } from "./WhereLine";

export type DeployStage = "project" | "database" | "secrets" | "app" | "deploy";

/** What each stage says while it runs. */
export const STAGE_LABEL: Record<DeployStage, string> = {
	project: "Setting up your project",
	database: "Creating the database",
	secrets: "Saving your secrets",
	app: "Creating the app",
	deploy: "Starting the deployment",
};

export interface DeployResult {
	projectId: string;
	serviceId: string;
	deploymentId: string;
}

/** A deploy that stopped, with the stage it stopped at and, when the API named fields, the issues per field. */
export class DeployFailure extends Error {
	readonly stage: DeployStage;
	readonly issues: FieldIssue[];
	/** Set when the app was created but its deployment could not be queued, so the person can retry from its page. */
	readonly serviceId: string | undefined;

	constructor(stage: DeployStage, message: string, issues: FieldIssue[] = [], serviceId?: string) {
		super(message);
		this.name = "DeployFailure";
		this.stage = stage;
		this.issues = issues;
		this.serviceId = serviceId;
	}
}

/** Words for an API failure that a person can act on; the stage says what was being done. */
function failureFromApi(stage: DeployStage, info: ApiErrorInfo, rows: RecordRows): DeployFailure {
	if (info.code === "CONFLICT") {
		const what: Record<DeployStage, string> = {
			project:
				"A project with this name already exists. Pick it from the list, or choose another name.",
			database: "A database with this name already exists in this project. Choose another name.",
			secrets: info.message,
			app: "An app with this name already exists in this project. Choose another name.",
			deploy: info.message,
		};
		const path = stage === "app" ? "name" : stage === "database" ? "databaseLinks.0.service" : "";
		return new DeployFailure(stage, what[stage], path ? [fieldIssue(path, what[stage])] : []);
	}
	const issues = info.issues.length > 0 ? apiErrorToIssues(info, rows) : [];
	return new DeployFailure(stage, info.message, issues);
}

const fieldIssue = (path: string, message: string): FieldIssue => ({
	path,
	message,
	severity: "error",
	origin: "api",
});

/** The ids the flow has already created, so a retry after a failure continues instead of creating twice. */
interface Done {
	targetKey: string;
	ids: { projectId: string; environmentId: string } | null;
	database: string | null;
	secretsFor: string | null;
}

const targetKey = (t: Target): string =>
	t.kind === "new" ? `new:${t.name.trim()}` : `${t.projectId}:${t.environmentId}`;

/**
 * Runs the whole deploy of the guided flow through the same procedures the full editor uses: the project (with its
 * first environment, in one call), the database, the secrets of the locked variables, `service.create` with the
 * spec the shared form builder produced, and `service.deploy`. Each step happens once even when the person
 * presses Deploy again after a failure.
 */
export function useGuidedDeploy() {
	const client = useTRPCClient();
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const writeSecrets = useSecretWriter("");
	const [stage, setStage] = useState<DeployStage | null>(null);
	const done = useRef<Done>({ targetKey: "", ids: null, database: null, secretsFor: null });

	/**
	 * The project and environment the app goes into, creating them when the choice says so. A new project is made
	 * together with its first environment in one call. Calling it again for the same choice returns the same ids.
	 */
	const prepare = useCallback(
		async (target: Target): Promise<{ projectId: string; environmentId: string }> => {
			const key = targetKey(target);
			if (done.current.targetKey !== key) {
				done.current = { targetKey: key, ids: null, database: null, secretsFor: null };
			}
			if (done.current.ids) return done.current.ids;
			const noRows: RecordRows = { env: [], buildArgs: [] };
			let ids: { projectId: string; environmentId: string };
			try {
				if (target.kind === "new") {
					const made = await client.project.createWithEnvironment.mutate({
						name: target.name.trim(),
					});
					ids = { projectId: made.project.id, environmentId: made.environment.id };
				} else if (target.environmentId !== "") {
					ids = { projectId: target.projectId, environmentId: target.environmentId };
				} else {
					const made = await client.environment.create.mutate({
						projectId: target.projectId,
						name: "production",
					});
					ids = { projectId: target.projectId, environmentId: made.id };
				}
			} catch (e) {
				throw failureFromApi("project", apiError(e), noRows);
			}
			done.current.ids = ids;
			void queryClient.invalidateQueries(trpc.project.pathFilter());
			void queryClient.invalidateQueries(trpc.environment.pathFilter());
			return ids;
		},
		[client, queryClient, trpc],
	);

	const run = useCallback(
		async (input: {
			draft: GuidedDraft;
			detection: Detection | undefined;
			generated: GuidedContext["generated"];
			nodeId: string;
			target: Target;
		}): Promise<DeployResult> => {
			const { draft, detection, generated, nodeId, target } = input;
			const name = appName(draft);
			const form = buildGuidedForm(draft, { nodeId, detection, generated });
			const built = buildSpec(form, name);
			// nothing is created until the answers make a valid app
			if (!built.ok) {
				throw new DeployFailure("app", "Some answers need another look.", built.issues);
			}
			try {
				setStage("project");
				const { projectId, environmentId } = await prepare(target);

				const database = appDatabase(draft);
				if (database && !database.existing && done.current.database !== database.name) {
					setStage("database");
					try {
						await client.database.create.mutate({
							environmentId,
							nodeId,
							engine: database.engine,
							name: database.name,
							size: "small",
						});
					} catch (e) {
						throw failureFromApi("database", apiError(e), form);
					}
					done.current.database = database.name;
				}

				const writes = planSecretWrites(form, name);
				if (writes.length > 0 && done.current.secretsFor !== name) {
					setStage("secrets");
					const outcome = await writeSecrets(writes, environmentId);
					if (outcome.failed) {
						throw new DeployFailure("secrets", outcome.failed.message, [
							fieldIssue(outcome.failed.write.path, outcome.failed.message),
						]);
					}
					done.current.secretsFor = name;
				}

				setStage("app");
				let serviceId: string;
				try {
					serviceId = (
						await client.service.create.mutate({ environmentId, name, spec: built.spec })
					).id;
				} catch (e) {
					throw failureFromApi("app", apiError(e), form);
				}

				setStage("deploy");
				let deploymentId: string;
				try {
					deploymentId = (await client.service.deploy.mutate({ id: serviceId })).deploymentId;
				} catch (e) {
					const failure = failureFromApi("deploy", apiError(e), form);
					throw new DeployFailure("deploy", failure.message, failure.issues, serviceId);
				}
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				void queryClient.invalidateQueries(trpc.database.pathFilter());
				void queryClient.invalidateQueries(trpc.deployment.pathFilter());
				return { projectId, serviceId, deploymentId };
			} finally {
				setStage(null);
			}
		},
		[client, queryClient, trpc, writeSecrets, prepare],
	);

	return { run, prepare, stage };
}
