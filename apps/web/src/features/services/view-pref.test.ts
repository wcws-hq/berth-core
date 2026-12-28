import { describe, expect, it } from "vitest";
import { readServicesView, writeServicesView } from "./view-pref";

const memory = () => {
	const data = new Map<string, string>();
	return {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => void data.set(k, v),
	};
};

describe("services view preference", () => {
	it("starts as a list and remembers a grid", () => {
		const storage = memory();
		expect(readServicesView(storage)).toBe("list");
		writeServicesView("grid", storage);
		expect(readServicesView(storage)).toBe("grid");
		writeServicesView("list", storage);
		expect(readServicesView(storage)).toBe("list");
	});

	it("falls back to a list for an unknown stored value and when storage is blocked", () => {
		const storage = memory();
		storage.setItem("berth.services.view", "tiles");
		expect(readServicesView(storage)).toBe("list");
		const blocked = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("blocked");
			},
		};
		expect(readServicesView(blocked)).toBe("list");
		expect(() => writeServicesView("grid", blocked)).not.toThrow();
		expect(readServicesView(null)).toBe("list");
	});
});
