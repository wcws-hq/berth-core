import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dataPermissionProblems } from "./startup-checks";

function layout() {
	const dataDir = mkdtempSync(join(tmpdir(), "wcws-perms-"));
	const keys = join(dataDir, "keys");
	mkdirSync(keys, { mode: 0o700 });
	writeFileSync(join(keys, "master.keys.json"), "{}", { mode: 0o600 });
	writeFileSync(join(keys, "auth.secret"), "x", { mode: 0o600 });
	chmodSync(dataDir, 0o700);
	return { dataDir, paths: { keys } };
}

describe.skipIf(process.platform === "win32")("dataPermissionProblems", () => {
	it("accepts a private layout and a data directory that does not exist yet", () => {
		expect(dataPermissionProblems(layout())).toEqual([]);
		expect(
			dataPermissionProblems({
				dataDir: "/nonexistent/wcws",
				paths: { keys: "/nonexistent/wcws/keys" },
			}),
		).toEqual([]);
	});

	it("flags a master key file that group or others can read", () => {
		const l = layout();
		chmodSync(join(l.paths.keys, "master.keys.json"), 0o644);
		const problems = dataPermissionProblems(l);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/master\.keys\.json has mode 644.*chmod 600/);
	});

	it("flags an open keys directory, the session secret and a world-writable data directory", () => {
		const l = layout();
		chmodSync(l.paths.keys, 0o750);
		chmodSync(join(l.paths.keys, "auth.secret"), 0o640);
		chmodSync(l.dataDir, 0o777);
		const problems = dataPermissionProblems(l);
		expect(problems.map((p) => p.split(" ")[0])).toEqual([
			l.dataDir,
			l.paths.keys,
			join(l.paths.keys, "auth.secret"),
		]);
	});

	it("tolerates a data directory readable by others (only writes matter there)", () => {
		const l = layout();
		chmodSync(l.dataDir, 0o755);
		expect(dataPermissionProblems(l)).toEqual([]);
	});

	it("does nothing on Windows", () => {
		const l = layout();
		chmodSync(join(l.paths.keys, "master.keys.json"), 0o666);
		expect(dataPermissionProblems(l, "win32")).toEqual([]);
	});
});
