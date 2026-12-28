import { scopeName } from "@wcws/runtime";
import type { DesiredWorkload, WorkloadRef } from "@wcws/shared";

export function refOf(desired: DesiredWorkload): WorkloadRef {
	return {
		workloadId: desired.workloadId,
		orgSlug: desired.orgSlug,
		projectSlug: desired.projectSlug,
		environmentSlug: desired.environmentSlug,
		name: desired.name,
	};
}

export function namespaceOf(ref: WorkloadRef): string {
	return scopeName(ref);
}
