import { describe, expect, it } from "vitest";
import {
	type PolicyValues,
	parseFormState,
	parseRegistries,
	policyPatch,
	toFormState,
} from "./policy-form";

const base: PolicyValues = {
	allowedRegistries: ["ghcr.io"],
	allowBaselineProfile: false,
	blockLatestTag: true,
	maxReplicas: null,
	maxMemoryMiB: null,
	maxCpuMillis: null,
	maxVolumes: null,
	maxVolumeGiB: null,
	baseDomain: null,
	acmeEmail: null,
	allowLocalRegistries: false,
	allowPrivateNotificationTargets: false,
	allowPrivateSsoProviders: false,
	allowPrivateProbes: false,
	allowPrivateImportSources: false,
	scanImages: false,
	blockCriticalVulnerabilities: true,
	buildRegistry: "localhost:5001",
	allowPublishedPorts: false,
	allowPublishOnAllInterfaces: false,
	allowPrivilegedHostPorts: false,
	allowExtraNetworks: false,
	allowDomainPathSplit: false,
	autoCheckImageUpdates: true,
	autoScanImages: false,
	autoDnsRecords: false,
};

describe("policy form", () => {
	it("round-trips server values through the form", () => {
		const parsed = parseFormState(toFormState(base));
		expect(parsed).toEqual({ ok: true, value: base });
	});

	it("carries the private notification targets flag through parse and patch", () => {
		const on = parseFormState({ ...toFormState(base), allowPrivateNotificationTargets: true });
		expect(on).toEqual({ ok: true, value: { ...base, allowPrivateNotificationTargets: true } });
		expect(policyPatch(base, { ...base, allowPrivateNotificationTargets: true })).toEqual({
			allowPrivateNotificationTargets: true,
		});
	});

	it("carries the private import sources flag through parse and patch", () => {
		const on = parseFormState({ ...toFormState(base), allowPrivateImportSources: true });
		expect(on).toEqual({ ok: true, value: { ...base, allowPrivateImportSources: true } });
		expect(policyPatch(base, { ...base, allowPrivateImportSources: true })).toEqual({
			allowPrivateImportSources: true,
		});
	});

	it("sends the whole policy object including the publish switches", () => {
		const res = parseFormState({
			...toFormState(base),
			allowPublishedPorts: true,
			allowPrivilegedHostPorts: true,
		});
		expect(res).toEqual({
			ok: true,
			value: { ...base, allowPublishedPorts: true, allowPrivilegedHostPorts: true },
		});
		if (res.ok) expect(Object.keys(res.value).sort()).toEqual(Object.keys(base).sort());
	});

	it("clears the publish sub-options when publishing is off", () => {
		const res = parseFormState({
			...toFormState({ ...base, allowPublishedPorts: true, allowPublishOnAllInterfaces: true }),
			allowPublishedPorts: false,
		});
		expect(res).toEqual({ ok: true, value: base });
	});

	it("splits, lowercases and de-duplicates registries", () => {
		expect(parseRegistries("GHCR.io, docker.io\nghcr.io  registry.local:5000")).toEqual([
			"ghcr.io",
			"docker.io",
			"registry.local:5000",
		]);
	});

	it("reports field errors for bad input", () => {
		const res = parseFormState({
			...toFormState(base),
			registries: "not a/registry",
			maxReplicas: "0",
			baseDomain: "bad domain",
			acmeEmail: "nope",
			buildRegistry: "bad registry",
		});
		expect(res.ok).toBe(false);
		if (!res.ok)
			expect(Object.keys(res.errors).sort()).toEqual([
				"acmeEmail",
				"baseDomain",
				"buildRegistry",
				"maxReplicas",
				"registries",
			]);
	});

	it("treats blank optional fields as null and accepts valid values", () => {
		const res = parseFormState({
			...toFormState(base),
			maxReplicas: "12",
			baseDomain: "Apps.Example.com",
			acmeEmail: "ops@example.com",
		});
		expect(res).toEqual({
			ok: true,
			value: {
				...base,
				maxReplicas: 12,
				baseDomain: "apps.example.com",
				acmeEmail: "ops@example.com",
			},
		});
	});

	it("carries the image update check switch through parse and patch", () => {
		const off = parseFormState({ ...toFormState(base), autoCheckImageUpdates: false });
		expect(off).toEqual({ ok: true, value: { ...base, autoCheckImageUpdates: false } });
		expect(policyPatch(base, { ...base, autoCheckImageUpdates: false })).toEqual({
			autoCheckImageUpdates: false,
		});
	});

	it("carries the image scan switch through parse and patch", () => {
		const on = parseFormState({ ...toFormState(base), autoScanImages: true });
		expect(on).toEqual({ ok: true, value: { ...base, autoScanImages: true } });
		expect(policyPatch(base, { ...base, autoScanImages: true })).toEqual({
			autoScanImages: true,
		});
	});

	it("carries the automatic DNS records switch through parse and patch", () => {
		const on = parseFormState({ ...toFormState(base), autoDnsRecords: true });
		expect(on).toEqual({ ok: true, value: { ...base, autoDnsRecords: true } });
		expect(policyPatch(base, { ...base, autoDnsRecords: true })).toEqual({
			autoDnsRecords: true,
		});
	});

	it("carries the resource limits through the form: empty is no limit, numbers are checked", () => {
		const limited = {
			...base,
			maxMemoryMiB: 2048,
			maxCpuMillis: 1000,
			maxVolumes: 0,
			maxVolumeGiB: 20,
		};
		expect(parseFormState(toFormState(limited))).toEqual({ ok: true, value: limited });
		expect(parseFormState(toFormState(base))).toEqual({ ok: true, value: base });
		const bad = parseFormState({
			...toFormState(base),
			maxMemoryMiB: "8",
			maxCpuMillis: "1.5",
			maxVolumes: "-1",
			maxVolumeGiB: "lots",
		});
		expect(bad.ok).toBe(false);
		if (!bad.ok) {
			expect(Object.keys(bad.errors).sort()).toEqual([
				"maxCpuMillis",
				"maxMemoryMiB",
				"maxVolumeGiB",
				"maxVolumes",
			]);
		}
	});

	it("builds a patch with only changed fields", () => {
		expect(policyPatch(base, { ...base, blockLatestTag: false, maxReplicas: 5 })).toEqual({
			blockLatestTag: false,
			maxReplicas: 5,
		});
		expect(policyPatch(base, base)).toEqual({});
	});
});
