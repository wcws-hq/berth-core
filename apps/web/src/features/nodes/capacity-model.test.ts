import { describe, expect, it } from "vitest";
import { capacityNote, type NodeCapacity } from "./capacity-model";

const node = (over: Partial<NodeCapacity>): NodeCapacity => ({
	nodeId: "nod_1",
	nodeName: "berth",
	totalMiB: 16_384,
	serviceCount: 4,
	committedMiB: 6144,
	percent: 37.5,
	level: "ok",
	...over,
});

describe("capacityNote", () => {
	it("states the promised memory without alarm when there is room", () => {
		expect(capacityNote(node({}))).toEqual({
			tone: "neutral",
			headline: "6.00 GiB promised of 16.0 GiB",
			detail: null,
		});
	});

	it("warns, and says what the server can do, when limits add up to more than the server has", () => {
		const note = capacityNote(node({ committedMiB: 20_000, percent: 122, level: "over" }));
		expect(note?.tone).toBe("danger");
		expect(note?.detail).toContain("more than the server has");
	});

	it("warns softly when most of the memory is promised", () => {
		expect(capacityNote(node({ committedMiB: 13_000, percent: 79, level: "tight" }))?.tone).toBe(
			"warn",
		);
	});

	it("says nothing for an empty server or one whose memory is unknown", () => {
		expect(capacityNote(node({ serviceCount: 0, committedMiB: 0 }))).toBeNull();
		expect(capacityNote(node({ totalMiB: null, percent: null, level: null }))).toBeNull();
	});
});
