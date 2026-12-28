import type { Deps } from "../../deps";
import { getAgentHub } from "../gateway/hub";
import { systemTransport } from "./probe";
import type { UptimeRuntime } from "./runner";

/** The production wiring: the real gateway hub, the guarded transport, the wall clock. */
export const runtimeOf = (deps: Pick<Deps, "db">): UptimeRuntime => ({
	db: deps.db,
	hub: getAgentHub,
	now: () => new Date(),
	random: Math.random,
	transport: systemTransport,
});
