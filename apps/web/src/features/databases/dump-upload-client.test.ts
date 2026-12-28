import { describe, expect, it } from "vitest";
import { type DumpTransport, uploadDump } from "./dump-upload-client";

type Answer = Awaited<ReturnType<DumpTransport["send"]>>;

/** A transport that answers from a script and records what was asked, so the loop runs without a network. */
function scripted(answers: Answer[]) {
	const requests: string[] = [];
	const pauses: number[] = [];
	const transport: DumpTransport = {
		async send(method, url, body) {
			requests.push(`${method} ${url}${body ? ` ${await body.text()}` : ""}`);
			const next = answers.shift();
			if (!next) throw new Error(`No scripted answer for ${method} ${url}`);
			return next;
		},
		async pause(ms) {
			pauses.push(ms);
		},
	};
	return { transport, requests, pauses };
}

const file = new Blob(["abcdefghij"]);
const to = { path: "/api/database-dumps/dmp_1", partBytes: 4 };
const ok = (received: number): Answer => ({ status: 200, body: { received } });
const done: Answer = { status: 200, body: { sizeBytes: 10, sha256: "x", format: "sql" } };

describe("uploadDump", () => {
	it("sends the parts in order, each at the offset the server confirmed, then completes", async () => {
		const { transport, requests } = scripted([ok(4), ok(8), ok(10), done]);
		const progress: number[] = [];
		await uploadDump(file, to, transport, (sent) => progress.push(sent));
		expect(requests).toEqual([
			"PUT /api/database-dumps/dmp_1?offset=0 abcd",
			"PUT /api/database-dumps/dmp_1?offset=4 efgh",
			"PUT /api/database-dumps/dmp_1?offset=8 ij",
			"POST /api/database-dumps/dmp_1/complete",
		]);
		expect(progress.at(-1)).toBe(10);
	});

	it("continues from where the server says its stored bytes end after a 409", async () => {
		const { transport, requests, pauses } = scripted([
			ok(4),
			{ status: 409, body: { error: "This part does not continue.", received: 8 } },
			ok(10),
			done,
		]);
		await uploadDump(file, to, transport, () => {});
		expect(requests.slice(1, 3)).toEqual([
			"PUT /api/database-dumps/dmp_1?offset=4 efgh",
			"PUT /api/database-dumps/dmp_1?offset=8 ij",
		]);
		expect(pauses).toEqual([]);
	});

	it("sends a failed part again, and gives up after three more tries", async () => {
		const lost: Answer = { status: 0, body: null };
		const once = scripted([lost, ok(4), ok(8), ok(10), done]);
		await uploadDump(file, to, once.transport, () => {});
		expect(once.requests.slice(0, 2)).toEqual([
			"PUT /api/database-dumps/dmp_1?offset=0 abcd",
			"PUT /api/database-dumps/dmp_1?offset=0 abcd",
		]);

		const never = scripted([ok(4), lost, lost, lost, lost]);
		await expect(uploadDump(file, to, never.transport, () => {})).rejects.toThrow(
			/connection to Berth was lost/,
		);
		expect(never.requests).toHaveLength(5);
		expect(never.pauses).toHaveLength(3);
	});

	it.each([401, 413, 507])(
		"stops at once on a %i and shows what the server said",
		async (status) => {
			const { transport, requests } = scripted([
				ok(4),
				{ status, body: { error: "The server refused this part.", received: 4 } },
			]);
			await expect(uploadDump(file, to, transport, () => {})).rejects.toThrow(
				"The server refused this part.",
			);
			expect(requests).toHaveLength(2);
		},
	);

	it("asks again while the server is still storing, and reports a file it will not take", async () => {
		const busy: Answer = { status: 409, body: { error: "This dump is still being stored." } };
		const waited = scripted([ok(10), busy, busy, done]);
		await uploadDump(file, { ...to, partBytes: 16 }, waited.transport, () => {});
		expect(waited.pauses).toEqual([3000, 3000]);

		const refused = scripted([
			ok(10),
			{ status: 415, body: { error: "This file is a MySQL dump, not a PostgreSQL one." } },
		]);
		await expect(
			uploadDump(file, { ...to, partBytes: 16 }, refused.transport, () => {}),
		).rejects.toThrow("This file is a MySQL dump, not a PostgreSQL one.");
	});

	it("stops asking for the check after two minutes", async () => {
		const busy: Answer = { status: 409, body: { error: "This dump is still being stored." } };
		const { transport, pauses } = scripted([ok(10), ...Array<Answer>(60).fill(busy)]);
		await expect(uploadDump(file, { ...to, partBytes: 16 }, transport, () => {})).rejects.toThrow(
			"This dump is still being stored.",
		);
		expect(pauses.reduce((a, b) => a + b, 0)).toBe(120_000);
	});
});
