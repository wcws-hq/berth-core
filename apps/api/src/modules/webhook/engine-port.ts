import type { DeployEngine } from "@wcws/shared";

/**
 * The webhook handler reaches the deploy engine only through this accessor, so the module has no
 * compile-time dependency on the deploy module. The integrator calls `setDeployEngine` once at
 * startup, after the engine is constructed (see apps/api/src/main.ts).
 */
let engine: DeployEngine | null = null;

export function setDeployEngine(next: DeployEngine | null): void {
	engine = next;
}

/** Null until the engine is wired; the webhook route then answers 503 and the provider retries. */
export function getDeployEngine(): DeployEngine | null {
	return engine;
}
