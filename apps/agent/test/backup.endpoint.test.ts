import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStore, type EndpointNetwork } from "../src/backup/storage";
import { FakeS3 } from "./helpers/fake-s3";

const destination = (endpoint: string) =>
	({
		type: "s3",
		endpoint,
		region: "us-east-1",
		bucket: "wcws-test",
		prefix: "backups/prod",
		accessKeyId: "AKIATESTKEY",
		secretAccessKey: "test-secret-key",
		forcePathStyle: true,
	}) as const;

/** A resolver that answers from a table and remembers what it was asked. */
function resolver(table: Record<string, string[]>) {
	const asked: string[] = [];
	const network: EndpointNetwork = {
		async resolve(host) {
			asked.push(host);
			return table[host] ?? [];
		},
	};
	return { network, asked };
}

describe("S3 endpoint guard on the node", () => {
	let s3: FakeS3;
	let dataDir: string;
	const signal = new AbortController().signal;

	beforeEach(async () => {
		s3 = await FakeS3.start();
		dataDir = mkdtempSync(join(tmpdir(), "wcws-endpoint-"));
	});
	afterEach(async () => {
		await s3.close();
		rmSync(dataDir, { recursive: true, force: true });
	});

	const body = () => Readable.from([Buffer.from("payload")]);

	it.each([
		["169.254.169.254", "AWS, GCP, Azure, DigitalOcean"],
		["100.100.100.200", "Alibaba Cloud"],
		["168.63.129.16", "Azure wire server"],
		["192.0.0.192", "Oracle Cloud"],
		["fd00:ec2::254", "AWS IPv6"],
		["fe80::1", "link-local"],
		["::ffff:169.254.169.254", "IPv4-mapped metadata"],
	])(
		"refuses a host name that resolves to %s (%s), before any request is sent",
		async (address) => {
			const { network } = resolver({ "storage.attacker.example": [address] });
			const store = createStore(
				destination(`http://storage.attacker.example:${s3.port}`),
				dataDir,
				network,
			);
			await expect(store.put("a.age", body(), signal)).rejects.toMatchObject({
				code: "POLICY_VIOLATION",
			});
			await expect(store.open("a.age", signal)).rejects.toMatchObject({ code: "POLICY_VIOLATION" });
			await expect(store.remove("a.age", signal)).rejects.toMatchObject({
				code: "POLICY_VIOLATION",
			});
			expect(s3.requests).toEqual([]);
			await store.close();
		},
	);

	it("refuses an endpoint that is a metadata address literal", async () => {
		const { network } = resolver({});
		for (const host of ["169.254.169.254", "100.100.100.200", "[fd00:ec2::254]"]) {
			const store = createStore(destination(`http://${host}`), dataDir, network);
			await expect(store.remove("a.age", signal)).rejects.toMatchObject({
				code: "POLICY_VIOLATION",
			});
			await store.close();
		}
	});

	it("refuses a name when any one of its addresses is forbidden", async () => {
		const { network } = resolver({ "mixed.example": ["203.0.113.9", "169.254.169.254"] });
		const store = createStore(destination(`http://mixed.example:${s3.port}`), dataDir, network);
		await expect(store.put("a.age", body(), signal)).rejects.toMatchObject({
			code: "POLICY_VIOLATION",
		});
		await store.close();
	});

	it("still reaches a private or loopback object store, as backups have always been allowed to", async () => {
		const { network, asked } = resolver({ "minio.lan.example": ["127.0.0.1"] });
		const store = createStore(destination(`http://minio.lan.example:${s3.port}`), dataDir, network);
		await store.put("ok.age", body(), signal);
		expect(s3.objects.get("wcws-test/backups/prod/ok.age")?.toString()).toBe("payload");
		expect(asked).toContain("minio.lan.example");
		await store.close();

		const literal = createStore(destination(s3.endpoint), dataDir, resolver({}).network);
		await literal.put("lit.age", body(), signal);
		expect(s3.objects.has("wcws-test/backups/prod/lit.age")).toBe(true);
		await literal.close();
	});

	it("resolves again when the connection is made, so a name that changes its answer cannot slip through", async () => {
		const answers = [["127.0.0.1"], ["127.0.0.1"], ["169.254.169.254"]];
		let call = 0;
		const network: EndpointNetwork = {
			async resolve() {
				return answers[Math.min(call++, answers.length - 1)] ?? [];
			},
		};
		const store = createStore(destination(`http://rebind.example:${s3.port}`), dataDir, network);
		// The pre-check and the connection each resolve; the third answer is a metadata address.
		await store.put("first.age", body(), signal);
		await expect(store.put("second.age", body(), signal)).rejects.toBeTruthy();
		expect(s3.objects.has("wcws-test/backups/prod/second.age")).toBe(false);
		await store.close();
	});
});
