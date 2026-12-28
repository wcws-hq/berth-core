import { describe, expect, it, vi } from "vitest";
import { isStaleAssetError, reloadForNewVersion } from "./stale-assets";

const memory = () => {
	const data = new Map<string, string>();
	return {
		getItem: (k: string) => data.get(k) ?? null,
		setItem: (k: string, v: string) => void data.set(k, v),
	};
};

describe("isStaleAssetError", () => {
	it.each([
		"Failed to fetch dynamically imported module: https://app.berth.wcws.net/assets/NewDatabasePage-281L7-oB.js",
		"error loading dynamically imported module: https://x/assets/a.js",
		"Importing a module script failed.",
		"Failed to load module script: Expected a JavaScript module script",
		"Unable to preload CSS for /assets/index-abc.css",
	])("recognises %s", (message) => {
		expect(isStaleAssetError(new Error(message))).toBe(true);
		expect(isStaleAssetError(message)).toBe(true);
	});

	it("leaves ordinary errors to the crash screen", () => {
		expect(isStaleAssetError(new Error("Cannot read properties of undefined"))).toBe(false);
		expect(isStaleAssetError(new Error("Network request failed"))).toBe(false);
		expect(isStaleAssetError(null)).toBe(false);
		expect(isStaleAssetError({ message: "Failed to fetch dynamically imported module" })).toBe(
			false,
		);
	});
});

describe("reloadForNewVersion", () => {
	it("reloads once, then refuses inside the guard window so a missing file cannot loop", () => {
		const store = memory();
		const reload = vi.fn();
		expect(reloadForNewVersion(reload, 1_000_000, store)).toBe(true);
		expect(reloadForNewVersion(reload, 1_010_000, store)).toBe(false);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("reloads again for a later, separate upgrade", () => {
		const store = memory();
		const reload = vi.fn();
		reloadForNewVersion(reload, 1_000_000, store);
		expect(reloadForNewVersion(reload, 1_000_000 + 31_000, store)).toBe(true);
		expect(reload).toHaveBeenCalledTimes(2);
	});

	it("does nothing when storage is blocked, because it could not guard against a loop", () => {
		const reload = vi.fn();
		expect(reloadForNewVersion(reload, 1, null)).toBe(false);
		const throwing = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => undefined,
		};
		expect(reloadForNewVersion(reload, 1, throwing)).toBe(false);
		expect(reload).not.toHaveBeenCalled();
	});
});
