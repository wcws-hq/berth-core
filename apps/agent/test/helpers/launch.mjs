// Runs the agent entry point in a plain node process (no wrapper), so signals reach the agent itself.
import { register } from "tsx/esm/api";

register();
await import("../../src/main.ts");
