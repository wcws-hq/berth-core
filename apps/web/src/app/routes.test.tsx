import type { RouteObject } from "react-router";
import { describe, expect, it } from "vitest";
import { ALL_NAV_ITEMS } from "./nav";
import type { RouteHandle } from "./route-handle";
import { routes } from "./routes";

function collect(list: RouteObject[], base = ""): string[] {
	return list.flatMap((r) => {
		const here = r.path ? `${base}/${r.path}`.replace(/\/+/g, "/") : base;
		const self = r.path || r.index ? [here || "/"] : [];
		return [...self, ...collect(r.children ?? [], here)];
	});
}

describe("route table", () => {
	const paths = collect(routes);

	it("has a route for every sidebar and palette destination", () => {
		for (const item of ALL_NAV_ITEMS) expect(paths).toContain(item.path);
	});

	it("exposes the public auth routes", () => {
		expect(paths).toEqual(
			expect.arrayContaining(["/sign-in", "/setup", "/reset-password", "/invite/:invitationId"]),
		);
	});

	it("keeps the design gallery out of the route table unless running in development", () => {
		// vitest runs with import.meta.env.DEV = true, the production build replaces it with false
		expect(paths.includes("/_design")).toBe(import.meta.env.DEV);
	});

	it("ends with a catch-all 404", () => {
		expect(paths.at(-1)).toBe("/*");
	});

	it("gives every section route breadcrumb metadata", () => {
		const withHandle = (list: RouteObject[]): RouteObject[] =>
			list.flatMap((r) => [...(r.handle ? [r] : []), ...withHandle(r.children ?? [])]);
		// Sub-routes (settings tabs) carry crumbs too; only section routes map one-to-one to the nav.
		const crumbs = withHandle(routes)
			.filter((r) => (r.handle as RouteHandle).section !== undefined)
			.map((r) => (r.handle as RouteHandle).crumb);
		// The route array groups real pages and placeholders separately, so it is not in sidebar order.
		expect([...crumbs].sort()).toEqual(ALL_NAV_ITEMS.map((i) => i.label).sort());
	});
});
