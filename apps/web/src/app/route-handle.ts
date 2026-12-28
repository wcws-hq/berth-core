import type { SectionId } from "./nav";

/** Metadata every route may attach via `handle`. The topbar reads `crumb`, pages read `section`. */
export interface RouteHandle {
	crumb?: string;
	section?: SectionId;
}

export function isRouteHandle(value: unknown): value is RouteHandle {
	return typeof value === "object" && value !== null;
}
