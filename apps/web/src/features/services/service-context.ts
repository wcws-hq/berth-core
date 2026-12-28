import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import type { CanChecker } from "@/features/org/use-me";
import type { FieldIssue } from "./issues";
import type { NodeOptionsState } from "./nodes";
import type { SectionId } from "./sections/registry";
import type { BuildResult } from "./spec-form";
import type { ServiceDraft } from "./use-draft";
import type { PolicyStatus } from "./use-preflight";

type ServiceDto = inferRouterOutputs<AppRouter>["service"]["get"];

/** Everything a service tab needs. Tabs added later (deployments, logs, metrics) read from here too. */
export interface ServiceTabContext {
	service: ServiceDto;
	projectId: string;
	projectName: string;
	environmentName: string;
	draft: ServiceDraft;
	built: BuildResult;
	nodes: NodeOptionsState;
	can: CanChecker;
	readOnly: boolean;
	policy: { status: PolicyStatus; issues: readonly FieldIssue[] };
	memberName: (userId: string | null) => string;
	/** Switch the page to another tab by id. */
	openTab: (id: string) => void;
	/** Open the Configuration tab scrolled to a section. */
	jumpToSection: (id: SectionId) => void;
	/** Called after the service has been deleted, to leave the page without the unsaved-changes guard. */
	onDeleted: () => void;
}
