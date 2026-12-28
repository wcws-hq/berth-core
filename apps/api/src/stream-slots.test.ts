import { describe, expect, it } from "vitest";
import { releaseWhenDone, StreamSlots } from "./stream-slots";

describe("StreamSlots", () => {
	it("caps streams per user and per organization and frees a slot exactly once", () => {
		const slots = new StreamSlots(2, 3);
		const a1 = slots.acquire("u1", "o1");
		const a2 = slots.acquire("u1", "o1");
		expect(a1 && a2).toBeTruthy();
		expect(slots.acquire("u1", "o1")).toBeNull();
		const b1 = slots.acquire("u2", "o1");
		expect(b1).toBeTruthy();
		// The organization is full now (3), whoever asks.
		expect(slots.acquire("u3", "o1")).toBeNull();
		expect(slots.acquire("u3", "o2")).toBeTruthy();
		a1?.();
		a1?.();
		expect(slots.acquire("u1", "o1")).toBeTruthy();
		expect(slots.acquire("u1", "o1")).toBeNull();
	});

	it("forgets users and organizations at zero so the maps cannot grow", () => {
		const slots = new StreamSlots(5, 5);
		const releases = Array.from({ length: 50 }, (_, i) => slots.acquire(`u${i}`, `o${i}`));
		for (const release of releases) release?.();
		expect(slots.open).toBe(0);
	});

	it("counts a user without an organization only against the user cap", () => {
		const slots = new StreamSlots(1, 1);
		expect(slots.acquire("u", null)).toBeTruthy();
		expect(slots.acquire("u", null)).toBeNull();
		expect(slots.acquire("v", "o")).toBeTruthy();
	});
});

async function* count(limit: number): AsyncGenerator<number> {
	for (let i = 0; i < limit; i++) yield i;
}

describe("releaseWhenDone", () => {
	it("releases when the stream completes", async () => {
		let released = 0;
		const seen: number[] = [];
		for await (const n of releaseWhenDone(count(3), () => released++)) seen.push(n);
		expect(seen).toEqual([0, 1, 2]);
		expect(released).toBe(1);
	});

	it("releases when the consumer stops early, even before reading anything", async () => {
		let released = 0;
		const iterator = releaseWhenDone(count(10), () => released++)[Symbol.asyncIterator]();
		await iterator.next();
		await iterator.return?.();
		expect(released).toBe(1);
		const unread = releaseWhenDone(count(10), () => released++)[Symbol.asyncIterator]();
		await unread.return?.();
		expect(released).toBe(2);
	});

	it("releases when the stream throws and rethrows", async () => {
		let released = 0;
		async function* failing(): AsyncGenerator<number> {
			yield 1;
			throw new Error("upstream failed");
		}
		const run = async () => {
			for await (const _ of releaseWhenDone(failing(), () => released++)) {
				// drain
			}
		};
		await expect(run()).rejects.toThrow("upstream failed");
		expect(released).toBe(1);
	});
});
