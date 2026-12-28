import rootPackage from "../../../package.json" with { type: "json" };

/**
 * The product version, read from the repository root package.json: the one place a release bumps it.
 * The API (`system.version`), the agent hello, the CLI, the web UI and the release scripts all take
 * it from there; `scripts/check-invariants.mjs` fails when a workspace package disagrees.
 */
export const VERSION: string = rootPackage.version;
