// Deploys every vendored template through the real DockerRuntime with the template's own security
// settings and checks that all of its services stay running. Cleans up containers, volumes and
// images as it goes.
//
//   scripts/heavy-lock.sh pnpm --filter @wcws/runtime-docker exec tsx scripts/templates-smoke.ts [templateId ...]
//
// Writes /tmp/wcws-verify/templates-smoke.json. Needs the edge proxy name free, so stop the stack first.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type DesiredWorkload,
	DesiredWorkloadSchema,
	ServiceSpecSchema,
	type WorkloadRef,
} from "@wcws/shared";
import { instantiateTemplate, listTemplates } from "@wcws/templates";
import { DockerRuntime } from "../src/index";

const only = process.argv.slice(2);
const dataDir = mkdtempSync(join(tmpdir(), "wcws-tsmoke-"));
const runtime = new DockerRuntime({ dataDir });
const out = "/tmp/wcws-verify/templates-smoke.json";
mkdirSync("/tmp/wcws-verify", { recursive: true });

type Result = { id: string; ok: boolean; reason?: string; seconds: number };
const results: Result[] = [];

function order<T extends { name: string; dependsOn: string[] }>(services: T[]): T[] {
	const done = new Set<string>();
	const sorted: T[] = [];
	while (sorted.length < services.length) {
		const next = services.find((s) => !done.has(s.name) && s.dependsOn.every((d) => done.has(d)));
		if (!next) throw new Error("dependency cycle");
		done.add(next.name);
		sorted.push(next);
	}
	return sorted;
}

function toWorkload(
	id: string,
	name: string,
	specInput: unknown,
	secretValues: Map<string, string>,
): DesiredWorkload {
	const spec = ServiceSpecSchema.parse(specInput);
	if (spec.source.type !== "image") throw new Error("template service is not image based");
	const { source, nodeId: _n, secretEnv, databaseLinks: _l, database: _d, ...rest } = spec;
	const secrets: Record<string, string> = {};
	for (const ref of secretEnv) {
		const v = secretValues.get(ref.secretName);
		if (v === undefined) throw new Error(`missing generated secret ${ref.secretName}`);
		secrets[ref.name] = v;
	}
	return DesiredWorkloadSchema.parse({
		workloadId: `svc_${id}_${name}`.slice(0, 60),
		revisionId: "rev_1",
		orgSlug: "tsmoke",
		projectSlug: "tmpl",
		environmentSlug:
			id
				.slice(0, 24)
				.replace(/[^a-z0-9-]/g, "-")
				.replace(/-+$/, "") || "t",
		name,
		image: source.image,
		secrets,
		podSecurityEnforce: "restricted",
		spec: rest,
	});
}

async function runOne(id: string): Promise<Result> {
	const started = Date.now();
	const refs: WorkloadRef[] = [];
	const images = new Set<string>();
	try {
		const inst = instantiateTemplate(id, {
			projectSlug: "tmpl",
			nodeId: "nod_smoke",
			baseDomain: "smoke.localhost",
		});
		const secretValues = new Map(inst.generatedSecrets.map((s) => [s.name, s.value]));
		for (const svc of order(inst.services)) {
			const w = toWorkload(id, svc.name, svc.spec, secretValues);
			images.add(w.image);
			refs.push({
				workloadId: w.workloadId,
				orgSlug: w.orgSlug,
				projectSlug: w.projectSlug,
				environmentSlug: w.environmentSlug,
				name: w.name,
			});
			const ctl = new AbortController();
			const timer = setTimeout(() => ctl.abort(), 4 * 60_000);
			try {
				await runtime.apply(w, { onProgress: () => undefined, signal: ctl.signal });
			} finally {
				clearTimeout(timer);
			}
		}
		await sleep(15_000);
		const statuses = await runtime.status(refs);
		const bad = statuses.filter((s) => s.phase !== "running" || s.readyReplicas < 1);
		if (bad.length > 0) {
			return {
				id,
				ok: false,
				reason: bad.map((s) => `${s.workloadId}: ${s.phase} ${s.message ?? ""}`.trim()).join("; "),
				seconds: (Date.now() - started) / 1000,
			};
		}
		return { id, ok: true, seconds: (Date.now() - started) / 1000 };
	} catch (e) {
		return {
			id,
			ok: false,
			reason: (e instanceof Error ? e.message : String(e)).slice(0, 400),
			seconds: (Date.now() - started) / 1000,
		};
	} finally {
		for (const ref of refs.reverse())
			await runtime.remove(ref, { purgeVolumes: true }).catch(() => undefined);
		for (const image of images) {
			try {
				execFileSync("docker", ["image", "rm", image], { stdio: "ignore" });
			} catch {
				// still referenced by another container or already gone
			}
		}
	}
}

try {
	await runtime.prepare({ httpPort: 18090, httpsPort: 18444 });
	const ids = only.length > 0 ? only : listTemplates().map((t) => t.id);
	for (const id of ids) {
		const r = await runOne(id);
		results.push(r);
		process.stdout.write(
			`${r.ok ? "PASS" : "FAIL"} ${id} (${r.seconds.toFixed(0)}s)${r.reason ? ` ${r.reason}` : ""}\n`,
		);
		writeFileSync(out, JSON.stringify(results, null, 2));
	}
} finally {
	execFileSync("docker", ["rm", "-f", "wcws-edge-proxy"], { stdio: "ignore" });
	rmSync(dataDir, { recursive: true, force: true });
}
process.stdout.write(`\n${results.filter((r) => r.ok).length}/${results.length} templates ran\n`);
