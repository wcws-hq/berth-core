import { describe, expect, it } from "vitest";
import { readRawPreference, writeRawPreference } from "./log-prefs";

function memory(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	return {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => {
			data.set(key, value);
		},
		data,
	};
}

describe("raw view preference", () => {
	it("is off until it is turned on, and remembers both choices", () => {
		const storage = memory();
		expect(readRawPreference(storage)).toBe(false);
		writeRawPreference(true, storage);
		expect(readRawPreference(storage)).toBe(true);
		writeRawPreference(false, storage);
		expect(readRawPreference(storage)).toBe(false);
	});

	it("stores a flag and nothing else", () => {
		const storage = memory();
		writeRawPreference(true, storage);
		expect([...storage.data.values()]).toEqual(["1"]);
	});

	it("falls back to off when storage is blocked or missing", () => {
		const blocked = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("blocked");
			},
		};
		expect(readRawPreference(blocked)).toBe(false);
		expect(() => writeRawPreference(true, blocked)).not.toThrow();
		expect(readRawPreference(null)).toBe(false);
		expect(() => writeRawPreference(true, null)).not.toThrow();
	});
});
