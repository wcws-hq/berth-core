import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import type { ServiceTabContext } from "../services/service-context";
import { SERVICE_TABS } from "../services/service-tabs";

const ctx = { service: { id: "svc_1" } } as unknown as ServiceTabContext;

const handlers = {
	"uptime.check.list": () => ({ items: [], nextCursor: null }),
	"uptime.incident.list": () => ({ items: [], nextCursor: null }),
	"uptime.check.addFromService": () => ({ created: [], skipped: 2 }),
};

const tab = SERVICE_TABS.find((t) => t.id === "uptime");

describe("service Uptime tab", () => {
	it("is registered in the service tabs", () => {
		expect(tab).toBeDefined();
	});

	it("adds checks from the service's domains, for the control plane by default", async () => {
		const view = renderWithApi(<>{tab?.render(ctx)}</>, handlers, ["uptime:read", "uptime:create"]);
		fireEvent.click(await screen.findByRole("button", { name: "Add checks from domains" }));
		await waitFor(() => expect(view.callsTo("uptime.check.addFromService")).toHaveLength(1));
		expect(view.callsTo("uptime.check.addFromService")[0]?.input).toEqual({
			serviceId: "svc_1",
			vantage: "control-plane",
		});
	});

	it("lists only this service's checks and hides creation without the permission", async () => {
		const view = renderWithApi(<>{tab?.render(ctx)}</>, handlers, ["uptime:read"]);
		expect(await screen.findByText("No checks yet")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add checks from domains" })).toBeNull();
		expect(view.callsTo("uptime.check.list")[0]?.input).toMatchObject({ serviceId: "svc_1" });
	});
});
