import {
	type DesiredWorkload,
	DesiredWorkloadSchema,
	type OpSchema,
	type WorkloadRef,
	WorkloadRefSchema,
} from "@wcws/shared";
import type { z } from "zod";

export function ref(name = "web", workloadId = `wl_${name}`): WorkloadRef {
	return WorkloadRefSchema.parse({
		workloadId,
		orgSlug: "acme-co",
		projectSlug: "shop",
		environmentSlug: "prod",
		name,
	});
}

export function workload(
	name = "web",
	overrides: { spec?: Record<string, unknown>; image?: string; workloadId?: string } = {},
): DesiredWorkload {
	return DesiredWorkloadSchema.parse({
		workloadId: overrides.workloadId ?? `wl_${name}`,
		revisionId: `rev_${name}_1`,
		orgSlug: "acme-co",
		projectSlug: "shop",
		environmentSlug: "prod",
		name,
		image: overrides.image ?? "registry.example.com/shop/web:1.4.2",
		spec: { replicas: 1, ports: [{ container: 8080 }], ...overrides.spec },
	});
}

export async function waitUntil(
	predicate: () => boolean,
	what: string,
	timeoutMs = 5_000,
	intervalMs = 5,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, intervalMs));
	}
}

/** Give the event loop room to deliver anything that was going to arrive. */
export function settle(ms = 50): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

export function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (reason: unknown) => void;
} {
	let resolve: (value: T) => void = () => undefined;
	let reject: (reason: unknown) => void = () => undefined;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** What the control plane may hand to the signer: ops before defaults are applied. */
export type OpInput = z.input<typeof OpSchema>;
