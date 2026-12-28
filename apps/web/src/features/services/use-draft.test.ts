import { renderHook } from "@testing-library/react";
import { type ServiceSpec, ServiceSpecSchema } from "@wcws/shared";
import { act } from "react";
import { describe, expect, it } from "vitest";
import { sectionForPath, sectionsWithPaths } from "./sections/registry";
import { type ServiceDraft, useServiceDraft } from "./use-draft";

const spec = (replicas: number): ServiceSpec =>
	ServiceSpecSchema.parse({
		source: { type: "image", image: "nginx:1.27" },
		nodeId: "nod_1",
		replicas,
	});

function edit(draft: ServiceDraft | null, replicas: string): void {
	if (!draft) throw new Error("draft not ready");
	draft.setForm({ ...draft.form, replicas });
}

type Props = { service: { currentRevisionId: string | null; spec: ServiceSpec } };

describe("useServiceDraft", () => {
	it("adopts the saved spec and is clean until edited", () => {
		const { result } = renderHook((p: Props) => useServiceDraft(p.service), {
			initialProps: { service: { currentRevisionId: "rev_1", spec: spec(1) } },
		});
		expect(result.current?.dirty).toBe(false);
		expect(result.current?.form.replicas).toBe("1");
	});

	it("turns dirty on an edit and clean again on discard", () => {
		const { result } = renderHook((p: Props) => useServiceDraft(p.service), {
			initialProps: { service: { currentRevisionId: "rev_1", spec: spec(1) } },
		});
		act(() => edit(result.current, "3"));
		expect(result.current?.dirty).toBe(true);
		act(() => result.current?.discard());
		expect(result.current?.dirty).toBe(false);
		expect(result.current?.form.replicas).toBe("1");
	});

	it("keeps unsaved edits when a new revision arrives, but follows it when clean", () => {
		const { result, rerender } = renderHook((p: Props) => useServiceDraft(p.service), {
			initialProps: { service: { currentRevisionId: "rev_1", spec: spec(1) } },
		});
		rerender({ service: { currentRevisionId: "rev_2", spec: spec(2) } });
		expect(result.current?.form.replicas).toBe("2");

		act(() => edit(result.current, "9"));
		rerender({ service: { currentRevisionId: "rev_3", spec: spec(4) } });
		expect(result.current?.form.replicas).toBe("9");
		expect(result.current?.dirty).toBe(true);
	});

	it("commit treats the edits as saved, so the next revision is adopted", () => {
		const { result, rerender } = renderHook((p: Props) => useServiceDraft(p.service), {
			initialProps: { service: { currentRevisionId: "rev_1", spec: spec(1) } },
		});
		act(() => edit(result.current, "5"));
		act(() => result.current?.commit());
		expect(result.current?.dirty).toBe(false);
		rerender({ service: { currentRevisionId: "rev_2", spec: spec(5) } });
		expect(result.current?.form.replicas).toBe("5");
	});

	it("loads another spec as an unsaved draft", () => {
		const { result } = renderHook((p: Props) => useServiceDraft(p.service), {
			initialProps: { service: { currentRevisionId: "rev_2", spec: spec(2) } },
		});
		act(() => result.current?.load(spec(1)));
		expect(result.current?.form.replicas).toBe("1");
		expect(result.current?.dirty).toBe(true);
	});
});

describe("section routing", () => {
	it("maps field paths to the section that owns them", () => {
		expect(sectionForPath("source.build.args.0.key")).toBe("source");
		expect(sectionForPath("name")).toBe("source");
		expect(sectionForPath("nodeId")).toBe("placement");
		expect(sectionForPath("env.2.value")).toBe("environment");
		expect(sectionForPath("secretEnv.0.secretName")).toBe("environment");
		expect(sectionForPath("databaseLinks.0.env")).toBe("environment");
		expect(sectionForPath("domains.1.port")).toBe("domains");
		expect(sectionForPath("security.capabilitiesAdd")).toBe("security");
		expect(sectionForPath("")).toBeNull();
		expect(sectionForPath("portsX")).toBeNull();
	});

	it("collects the distinct sections a list of paths touches", () => {
		expect([...sectionsWithPaths(["env", "env.A", "replicas", "unknown"])].sort()).toEqual([
			"environment",
			"placement",
		]);
	});
});
