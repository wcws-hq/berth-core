import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	createByteSource,
	randomBase64,
	randomHex,
	randomPassword,
	randomUuid,
	runHelper,
	signHs256Jwt,
} from "../src/helpers";
import { interpolate, parseDurationSeconds, splitCommand } from "../src/interpolate";
import { seededRandom } from "./seeded";

const deps = (seed = "a", vars: Record<string, string> = {}) => ({
	src: createByteSource(seededRandom(seed)),
	now: () => new Date("2030-01-01T00:00:00Z"),
	variable: (name: string) => vars[name],
});

describe("helper generators", () => {
	it.each([1, 7, 16, 32, 64, 257])(
		"password:%i has exactly that many alphanumeric characters",
		(n) => {
			const out = runHelper(`password:${n}`, deps());
			expect(out?.text).toHaveLength(n);
			expect(out?.text).toMatch(/^[A-Za-z0-9]+$/);
			expect(out?.secret).toBe(true);
		},
	);

	it("password defaults to 16 characters", () => {
		expect(runHelper("password", deps())?.text).toHaveLength(16);
	});

	it("password draws from the whole alphabet without bias artefacts", () => {
		const text = randomPassword(createByteSource(seededRandom("dist")), 6200);
		const counts = new Map<string, number>();
		for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
		expect(counts.size).toBe(62);
		for (const n of counts.values()) expect(n).toBeGreaterThan(50);
	});

	it.each([1, 3, 16, 32, 64])("base64:%i encodes that many random bytes", (n) => {
		const out = randomBase64(createByteSource(seededRandom("b")), n);
		expect(Buffer.from(out, "base64")).toHaveLength(n);
		expect(out).toHaveLength(4 * Math.ceil(n / 3));
	});

	it.each([1, 5, 8, 32, 33])("hash:%i has exactly that many hex characters", (n) => {
		const out = randomHex(createByteSource(seededRandom("c")), n);
		expect(out).toMatch(new RegExp(`^[0-9a-f]{${n}}$`));
	});

	it("uuid is a version 4 uuid", () => {
		expect(randomUuid(createByteSource(seededRandom("u")))).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});

	it("is deterministic for one seed and differs between seeds", () => {
		const a1 = runHelper("password:32", deps("same"))?.text;
		const a2 = runHelper("password:32", deps("same"))?.text;
		const b = runHelper("password:32", deps("other"))?.text;
		expect(a1).toBe(a2);
		expect(a1).not.toBe(b);
	});

	it("does not depend on how the source chunks its bytes only through its content", () => {
		const bytes = Uint8Array.from({ length: 64 }, (_, i) => i * 3);
		const whole = createByteSource(() => bytes);
		const reused = new Uint8Array(1);
		let i = 0;
		const oneByOne = createByteSource(() => {
			reused[0] = bytes[i++ % 64] ?? 0;
			return reused;
		});
		expect(Buffer.from(whole.take(40))).toEqual(Buffer.from(oneByOne.take(40)));
	});

	it("rejects an exhausted source instead of looping", () => {
		expect(() => createByteSource(() => new Uint8Array(0)).take(1)).toThrow(/no bytes/);
	});

	it.each(["password:0", "password:abc", "password:99999", "hash:-1", "base64:0"])(
		"rejects the invalid helper ${%s}",
		(token) => {
			expect(() => runHelper(token, deps())).toThrow(/length|integer/);
		},
	);

	it("jwt signs a valid HS256 token with the secret and payload variables", () => {
		const out = runHelper(
			"jwt:secret:payload",
			deps("j", { secret: "s3cret", payload: '{"role":"anon","exp":1893456000}' }),
		);
		const [h, p, sig] = out?.text.split(".") ?? [];
		expect(JSON.parse(Buffer.from(h ?? "", "base64url").toString())).toEqual({
			alg: "HS256",
			typ: "JWT",
		});
		expect(JSON.parse(Buffer.from(p ?? "", "base64url").toString())).toEqual({
			role: "anon",
			exp: 1893456000,
		});
		expect(sig).toBe(createHmac("sha256", "s3cret").update(`${h}.${p}`).digest("base64url"));
		expect(out?.secret).toBe(true);
		expect(signHs256Jwt("s3cret", {})).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
	});

	it("jwt:N keeps the upstream legacy meaning of N random bytes as hex", () => {
		expect(runHelper("jwt:16", deps())?.text).toMatch(/^[0-9a-f]{32}$/);
	});

	it("jwt rejects a payload that is not a JSON object", () => {
		expect(() => runHelper("jwt:k:nope", deps())).toThrow(/valid JSON/);
		expect(() => runHelper("jwt:k:[1]", deps())).toThrow(/object/);
		expect(() => runHelper("jwt", deps())).toThrow(/secret/);
	});

	it("timestamp helpers use the injected clock and parse ISO instants", () => {
		expect(runHelper("timestamp", deps())?.text).toBe("1893456000000");
		expect(runHelper("timestamps", deps())?.text).toBe("1893456000");
		expect(runHelper("timestamps:2030-01-01T00:00:00Z", deps())?.text).toBe("1893456000");
		expect(() => runHelper("timestamps:garbage", deps())).toThrow(/ISO 8601/);
	});

	it("username and email are not secret and email is built from a username", () => {
		const u = runHelper("username", deps("x"));
		const e = runHelper("email", deps("x"));
		expect(u?.secret).toBe(false);
		expect(e?.text).toBe(`${u?.text}@example.com`);
	});

	it("returns null for tokens that are not helpers", () => {
		expect(runHelper("main_domain", deps())).toBeNull();
	});
});

describe("compose interpolation", () => {
	const vars = new Map([
		["A", { text: "alpha", generated: false, origin: null }],
		["S", { text: "tok", generated: true, origin: "var:s" }],
		["E", { text: "", generated: false, origin: null }],
	]);
	const lookup = (n: string) => vars.get(n);

	it("supports plain, default, alternate and required forms", () => {
		expect(interpolate("$A-${A}-${B:-dflt}-${E:-empty}-${E-kept}-${A:+yes}-$$A", lookup).text).toBe(
			"alpha-alpha-dflt-empty--yes-$A",
		);
		expect(() => interpolate("${B:?need B}", lookup)).toThrow(/need B/);
	});

	it("reports unset variables and tracks generated values and origin", () => {
		const r = interpolate("x${NOPE}", lookup);
		expect(r.text).toBe("x");
		expect(r.notes[0]).toMatch(/NOPE/);
		expect(interpolate("${S}", lookup)).toMatchObject({ generated: true, origin: "var:s" });
		expect(interpolate("a-${S}", lookup)).toMatchObject({ generated: true, origin: null });
	});

	it("splits commands like a shell and parses durations", () => {
		expect(splitCommand(`sh -c "echo 'a b' && sleep 1" --x=\\ y`)).toEqual([
			"sh",
			"-c",
			"echo 'a b' && sleep 1",
			"--x= y",
		]);
		expect(() => splitCommand('a "b')).toThrow(/unterminated/);
		expect(parseDurationSeconds("1m30s")).toBe(90);
		expect(parseDurationSeconds("500ms")).toBe(1);
		expect(() => parseDurationSeconds("soon")).toThrow(/invalid duration/);
	});
});
