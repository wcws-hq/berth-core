import { describe, expect, it } from "vitest";
import { diffSpecs, groupDiff } from "./spec-diff";
import { toYaml } from "./spec-yaml";

describe("toYaml", () => {
	it("emits nested maps, lists and scalars", () => {
		const out = toYaml({
			source: { type: "image", image: "nginx:1.27" },
			replicas: 2,
			ports: [{ container: 8080, protocol: "tcp" }],
			command: ["node", "server.js"],
		});
		expect(out).toBe(
			[
				"source:",
				"  type: image",
				"  image: nginx:1.27",
				"replicas: 2",
				"ports:",
				"  - container: 8080",
				"    protocol: tcp",
				"command:",
				"  - node",
				"  - server.js",
				"",
			].join("\n"),
		);
	});

	it("quotes strings that would be misread as other types", () => {
		const out = toYaml({ a: "true", b: "123", c: "", d: "two words", e: "x: y", f: "#c", g: "-a" });
		expect(out).toContain('a: "true"');
		expect(out).toContain('b: "123"');
		expect(out).toContain('c: ""');
		expect(out).toContain('d: "two words"');
		expect(out).toContain('e: "x: y"');
		expect(out).toContain('f: "#c"');
		expect(out).toContain('g: "-a"');
	});

	it("writes empty containers inline, skips undefined and quotes odd keys", () => {
		const out = toYaml({ env: {}, ports: [], skipped: undefined, "weird key": 1, ok: false });
		expect(out).toBe('env: {}\nports: []\n"weird key": 1\nok: false\n');
	});

	it("keeps paths and urls bare", () => {
		expect(toYaml({ path: "/var/lib/app", url: "https://x.test/a?b=1" })).toBe(
			'path: /var/lib/app\nurl: "https://x.test/a?b=1"\n',
		);
	});
});

describe("diffSpecs", () => {
	const base = {
		replicas: 1,
		env: { LOG_LEVEL: "info", TZ: "UTC" },
		ports: [
			{ container: 8080, protocol: "tcp" },
			{ container: 9090, protocol: "tcp" },
		],
		domains: [{ host: "app.example.com", port: 8080, path: "/", https: true }],
		command: ["node", "a.js"],
		health: { type: "tcp", port: 8080 },
	};

	it("is empty for equal specs regardless of key order", () => {
		expect(diffSpecs(base, { ...base, env: { TZ: "UTC", LOG_LEVEL: "info" } })).toEqual([]);
	});

	it("reports scalar, record and optional-section changes", () => {
		const after = {
			...base,
			replicas: 3,
			env: { LOG_LEVEL: "debug", NEW: "1" },
			health: undefined,
		};
		expect(diffSpecs(base, after)).toEqual([
			{ section: "env", path: "env.LOG_LEVEL", kind: "changed", before: "info", after: "debug" },
			{ section: "env", path: "env.NEW", kind: "added", after: "1" },
			{ section: "env", path: "env.TZ", kind: "removed", before: "UTC" },
			{
				section: "health",
				path: "health",
				kind: "removed",
				before: '{"port":8080,"type":"tcp"}',
			},
			{ section: "replicas", path: "replicas", kind: "changed", before: "1", after: "3" },
		]);
	});

	it("matches list items by identity so removing the first port is one entry", () => {
		const after = { ...base, ports: [{ container: 9090, protocol: "tcp" }] };
		expect(diffSpecs(base, after)).toEqual([
			{
				section: "ports",
				path: "ports[8080/tcp]",
				kind: "removed",
				before: '{"container":8080,"protocol":"tcp"}',
			},
		]);
	});

	it("drills into a changed list item and treats plain arrays as one value", () => {
		const after = {
			...base,
			domains: [{ host: "app.example.com", port: 9090, path: "/", https: true }],
			command: ["node", "b.js"],
		};
		const entries = diffSpecs(base, after);
		expect(entries).toContainEqual({
			section: "domains",
			path: "domains[app.example.com/].port",
			kind: "changed",
			before: "8080",
			after: "9090",
		});
		expect(entries).toContainEqual({
			section: "command",
			path: "command",
			kind: "changed",
			before: '["node","a.js"]',
			after: '["node","b.js"]',
		});
	});

	it("groups entries by section in first-seen order", () => {
		const groups = groupDiff(diffSpecs(base, { ...base, replicas: 2, env: {} }));
		expect(groups.map(([section]) => section)).toEqual(["env", "replicas"]);
		expect(groups[0]?.[1]).toHaveLength(2);
	});
});
