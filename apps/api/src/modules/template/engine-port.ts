import { AppError, type DeployEngine } from "@wcws/shared";

let engine: DeployEngine | null = null;

/**
 * The deploy engine templates and databases hand their services to. Wired once at startup from the
 * deploy module (`setDeployEngine(await startDeployEngine(deps))`); tests install a recording fake.
 * Pass null to clear it.
 */
export function setDeployEngine(next: DeployEngine | null): void {
	engine = next;
}

export function getDeployEngine(): DeployEngine {
	if (!engine) throw new AppError("INTERNAL", "The deploy engine is not running.");
	return engine;
}
