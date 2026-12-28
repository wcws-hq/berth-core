import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { HOSTNAME_RE } from "@wcws/shared";
import { z } from "zod";

/** Straight from the API, so a contract change fails the typecheck here. */
export type PolicyValues = inferRouterOutputs<AppRouter>["settings"]["get"];

/** Text the form edits: registries one per line, optional fields as strings. */
export interface PolicyFormState {
	registries: string;
	allowBaselineProfile: boolean;
	blockLatestTag: boolean;
	maxReplicas: string;
	maxMemoryMiB: string;
	maxCpuMillis: string;
	maxVolumes: string;
	maxVolumeGiB: string;
	baseDomain: string;
	acmeEmail: string;
	allowLocalRegistries: boolean;
	allowPrivateNotificationTargets: boolean;
	allowPrivateSsoProviders: boolean;
	allowPrivateProbes: boolean;
	allowPrivateImportSources: boolean;
	scanImages: boolean;
	blockCriticalVulnerabilities: boolean;
	buildRegistry: string;
	allowPublishedPorts: boolean;
	allowPublishOnAllInterfaces: boolean;
	allowPrivilegedHostPorts: boolean;
	allowExtraNetworks: boolean;
	allowDomainPathSplit: boolean;
	autoCheckImageUpdates: boolean;
	autoDnsRecords: boolean;
	autoScanImages: boolean;
}

export type PolicyField =
	| "registries"
	| "maxReplicas"
	| "maxMemoryMiB"
	| "maxCpuMillis"
	| "maxVolumes"
	| "maxVolumeGiB"
	| "baseDomain"
	| "acmeEmail"
	| "buildRegistry";

const REGISTRY_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

export function toFormState(policy: PolicyValues): PolicyFormState {
	return {
		registries: policy.allowedRegistries.join("\n"),
		allowBaselineProfile: policy.allowBaselineProfile,
		blockLatestTag: policy.blockLatestTag,
		maxReplicas: policy.maxReplicas === null ? "" : String(policy.maxReplicas),
		maxMemoryMiB: policy.maxMemoryMiB === null ? "" : String(policy.maxMemoryMiB),
		maxCpuMillis: policy.maxCpuMillis === null ? "" : String(policy.maxCpuMillis),
		maxVolumes: policy.maxVolumes === null ? "" : String(policy.maxVolumes),
		maxVolumeGiB: policy.maxVolumeGiB === null ? "" : String(policy.maxVolumeGiB),
		baseDomain: policy.baseDomain ?? "",
		acmeEmail: policy.acmeEmail ?? "",
		allowLocalRegistries: policy.allowLocalRegistries,
		allowPrivateNotificationTargets: policy.allowPrivateNotificationTargets,
		allowPrivateSsoProviders: policy.allowPrivateSsoProviders,
		allowPrivateProbes: policy.allowPrivateProbes,
		allowPrivateImportSources: policy.allowPrivateImportSources,
		scanImages: policy.scanImages,
		blockCriticalVulnerabilities: policy.blockCriticalVulnerabilities,
		buildRegistry: policy.buildRegistry,
		allowPublishedPorts: policy.allowPublishedPorts,
		allowPublishOnAllInterfaces: policy.allowPublishOnAllInterfaces,
		allowPrivilegedHostPorts: policy.allowPrivilegedHostPorts,
		allowExtraNetworks: policy.allowExtraNetworks,
		allowDomainPathSplit: policy.allowDomainPathSplit,
		autoCheckImageUpdates: policy.autoCheckImageUpdates,
		autoDnsRecords: policy.autoDnsRecords,
		autoScanImages: policy.autoScanImages,
	};
}

export function parseRegistries(text: string): string[] {
	return [
		...new Set(
			text
				.split(/[\s,]+/)
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean),
		),
	];
}

export type PolicyParse =
	| { ok: true; value: PolicyValues }
	| { ok: false; errors: Partial<Record<PolicyField, string>> };

/** A whole-number limit from the form: null for an empty box (no limit), undefined when the text is not a valid number. */
function parseLimit(raw: string, min: number, max: number): number | null | undefined {
	const text = raw.trim();
	if (text === "") return null;
	const n = Number(text);
	return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}
export function parseFormState(form: PolicyFormState): PolicyParse {
	const errors: Partial<Record<PolicyField, string>> = {};

	const registries = parseRegistries(form.registries);
	const badRegistry = registries.find((r) => !REGISTRY_RE.test(r));
	if (badRegistry)
		errors.registries = `"${badRegistry}" is not a registry host (example: ghcr.io or registry.local:5000).`;
	else if (registries.length > 64) errors.registries = "At most 64 registries.";

	let maxReplicas: number | null = null;
	const rawMax = form.maxReplicas.trim();
	if (rawMax !== "") {
		const n = Number(rawMax);
		if (!Number.isInteger(n) || n < 1 || n > 50)
			errors.maxReplicas = "A whole number from 1 to 50, or empty for the platform maximum.";
		else maxReplicas = n;
	}

	const maxMemoryMiB = parseLimit(form.maxMemoryMiB, 32, 262_144);
	if (maxMemoryMiB === undefined)
		errors.maxMemoryMiB = "A whole number from 32 to 262144, or empty for no limit.";
	const maxCpuMillis = parseLimit(form.maxCpuMillis, 50, 64_000);
	if (maxCpuMillis === undefined)
		errors.maxCpuMillis = "A whole number from 50 to 64000, or empty for no limit.";
	const maxVolumes = parseLimit(form.maxVolumes, 0, 64);
	if (maxVolumes === undefined)
		errors.maxVolumes = "A whole number from 0 to 64, or empty for no limit.";
	const maxVolumeGiB = parseLimit(form.maxVolumeGiB, 1, 10_000);
	if (maxVolumeGiB === undefined)
		errors.maxVolumeGiB = "A whole number from 1 to 10000, or empty for no limit.";

	const domain = form.baseDomain.trim().toLowerCase();
	if (domain !== "" && !HOSTNAME_RE.test(domain))
		errors.baseDomain = "Enter a valid hostname, for example apps.example.com.";

	const email = form.acmeEmail.trim();
	if (email !== "" && !z.email().safeParse(email).success)
		errors.acmeEmail = "Enter a valid email address.";

	const buildRegistry = form.buildRegistry.trim().toLowerCase();
	if (!REGISTRY_RE.test(buildRegistry)) {
		errors.buildRegistry =
			"Enter a registry host, optionally with a port (example: localhost:5001).";
	}

	if (Object.keys(errors).length > 0) return { ok: false, errors };
	return {
		ok: true,
		value: {
			allowedRegistries: registries,
			allowBaselineProfile: form.allowBaselineProfile,
			blockLatestTag: form.blockLatestTag,
			maxReplicas,
			maxMemoryMiB: maxMemoryMiB ?? null,
			maxCpuMillis: maxCpuMillis ?? null,
			maxVolumes: maxVolumes ?? null,
			maxVolumeGiB: maxVolumeGiB ?? null,
			baseDomain: domain === "" ? null : domain,
			acmeEmail: email === "" ? null : email,
			allowLocalRegistries: form.allowLocalRegistries,
			allowPrivateNotificationTargets: form.allowPrivateNotificationTargets,
			allowPrivateSsoProviders: form.allowPrivateSsoProviders,
			allowPrivateProbes: form.allowPrivateProbes,
			allowPrivateImportSources: form.allowPrivateImportSources,
			scanImages: form.scanImages,
			blockCriticalVulnerabilities: form.blockCriticalVulnerabilities,
			buildRegistry,
			// Both sub-options only mean something while publishing is on, so turning it off clears them.
			allowPublishedPorts: form.allowPublishedPorts,
			allowPublishOnAllInterfaces: form.allowPublishedPorts && form.allowPublishOnAllInterfaces,
			allowPrivilegedHostPorts: form.allowPublishedPorts && form.allowPrivilegedHostPorts,
			allowExtraNetworks: form.allowExtraNetworks,
			allowDomainPathSplit: form.allowDomainPathSplit,
			autoCheckImageUpdates: form.autoCheckImageUpdates,
			autoDnsRecords: form.autoDnsRecords,
			autoScanImages: form.autoScanImages,
		},
	};
}

/** Only the fields that differ from what the server has, so the audit entry lists real changes. */
export function policyPatch(current: PolicyValues, next: PolicyValues): Partial<PolicyValues> {
	const patch: Partial<PolicyValues> = {};
	for (const key of Object.keys(next) as (keyof PolicyValues)[]) {
		if (JSON.stringify(current[key]) !== JSON.stringify(next[key])) {
			Object.assign(patch, { [key]: next[key] });
		}
	}
	return patch;
}
