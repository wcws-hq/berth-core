import { describe, expect, it } from "vitest";
import {
	MAX_WATCH_PATHS,
	matchesWatchPath,
	pushTouchesWatchPaths,
	WatchPathSchema,
	WatchPathsSchema,
} from "../src/watch-paths";

describe("watch path schema", () => {
	it.each(["src/**", "**/*.ts", "Dockerfile", "docs/*.md", "a/b?.txt", "./src"])(
		"accepts %s",
		(p) => {
			expect(WatchPathSchema.safeParse(p).success).toBe(true);
		},
	);
	it.each(["/etc/passwd", "../x", "a/../b", "", "a b", "a\\b", "a;b", "$(x)", "x".repeat(256)])(
		"rejects %j",
		(p) => {
			expect(WatchPathSchema.safeParse(p).success).toBe(false);
		},
	);
	it("caps the list", () => {
		expect(WatchPathsSchema.safeParse(Array(MAX_WATCH_PATHS).fill("a")).success).toBe(true);
		expect(WatchPathsSchema.safeParse(Array(MAX_WATCH_PATHS + 1).fill("a")).success).toBe(false);
	});
});

describe("matchesWatchPath", () => {
	it.each([
		["src/**", "src/a.ts", true],
		["src/**", "src/deep/er/a.ts", true],
		["src/**", "other/src/a.ts", false],
		["src/**", "src", false],
		["**/*.ts", "a.ts", true],
		["**/*.ts", "a/b/c.ts", true],
		["**/*.ts", "a/b/c.tsx", false],
		["*.md", "README.md", true],
		["*.md", "docs/guide.md", true],
		["docs/*.md", "docs/guide.md", true],
		["docs/*.md", "docs/sub/guide.md", false],
		["Dockerfile", "Dockerfile", true],
		["Dockerfile", "api/Dockerfile", true],
		["Dockerfile", "Dockerfile.dev", false],
		["api", "api/src/main.ts", true],
		["api", "apiary/x", false],
		["a?c.txt", "abc.txt", true],
		["a?c.txt", "a/c.txt", false],
		["src/**/test", "src/test", true],
		["src/**/test", "src/a/b/test", true],
		["./src/**", "src/a", true],
		["a.b", "aXb", false],
		["a+b", "a+b", true],
	])("%s vs %s is %s", (pattern, file, expected) => {
		expect(matchesWatchPath(file, [pattern])).toBe(expected);
	});

	it("matches when any pattern matches and never on an empty list", () => {
		expect(matchesWatchPath("x/y.go", ["a/**", "**/*.go"])).toBe(true);
		expect(matchesWatchPath("x/y.go", [])).toBe(false);
	});

	it("is safe on adversarial patterns", () => {
		const started = Date.now();
		matchesWatchPath("a".repeat(5000), ["**/**/**/**/**/**/**/**/b"]);
		expect(Date.now() - started).toBeLessThan(500);
	});
});

describe("pushTouchesWatchPaths", () => {
	it("deploys without patterns, with unknown files and on a match; skips otherwise", () => {
		expect(pushTouchesWatchPaths(["a"], undefined)).toEqual({
			deploy: true,
			reason: "no-patterns",
		});
		expect(pushTouchesWatchPaths(["a"], [])).toEqual({ deploy: true, reason: "no-patterns" });
		expect(pushTouchesWatchPaths(null, ["src/**"])).toEqual({
			deploy: true,
			reason: "unknown-files",
		});
		expect(pushTouchesWatchPaths(["src/a.ts"], ["src/**"])).toEqual({
			deploy: true,
			reason: "match",
		});
		expect(pushTouchesWatchPaths(["docs/a.md"], ["src/**"])).toEqual({
			deploy: false,
			reason: "no-match",
		});
		expect(pushTouchesWatchPaths([], ["src/**"])).toEqual({ deploy: false, reason: "no-match" });
	});
});
