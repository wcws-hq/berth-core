import { keepPreviousData, skipToken, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useTRPC } from "@/lib/trpc";
import { useDebouncedValue } from "./hooks";
import { errorsOnly, type FieldIssue, type RecordRows, violationToIssue } from "./issues";
import type { BuildResult } from "./spec-form";

export type PolicyStatus = "idle" | "checking" | "ok" | "blocked" | "unavailable";

const DEBOUNCE_MS = 450;

/**
 * Live policy feedback: after the form parses into a valid spec, `service.preflight` runs the
 * organization policy plus the node, registry, secret and domain checks, and returns every
 * violation without storing anything. Violations are mapped back onto form paths.
 */
export function usePreflight(input: {
	environmentId: string;
	serviceId?: string;
	built: BuildResult;
	/** Env and build-arg rows, so `env.KEY` violations land on the right row. */
	rows: RecordRows;
	enabled?: boolean;
	/** Reference paths whose secret is written only on save; "secret not found" is expected there. */
	pendingSecrets?: ReadonlySet<string>;
}) {
	const trpc = useTRPC();
	const { environmentId, serviceId, built, rows, enabled = true, pendingSecrets } = input;
	const spec = built.ok ? built.spec : null;
	const settledSpec = useDebouncedValue(spec, DEBOUNCE_MS);

	const query = useQuery({
		...trpc.service.preflight.queryOptions(
			enabled && environmentId && settledSpec
				? { environmentId, ...(serviceId ? { serviceId } : {}), spec: settledSpec }
				: skipToken,
		),
		placeholderData: keepPreviousData,
		staleTime: 0,
		retry: false,
	});

	const issues: FieldIssue[] = useMemo(
		() =>
			(query.data?.violations ?? [])
				.filter((v) => !(v.code === "SECRET_NOT_FOUND" && pendingSecrets?.has(v.path)))
				.map((v) => violationToIssue(v, rows)),
		[query.data, rows, pendingSecrets],
	);

	let status: PolicyStatus = "idle";
	if (spec) {
		if (query.isError) status = "unavailable";
		else if (query.isFetching || spec !== settledSpec || !query.data) status = "checking";
		else status = errorsOnly(issues).length === 0 ? "ok" : "blocked";
	}
	return { status, issues, error: query.error };
}
