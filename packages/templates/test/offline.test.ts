import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildDatabaseSpec,
	databaseCatalog,
	getTemplate,
	instantiateTemplate,
	listTemplates,
} from "../src/index";

const srcDir = join(import.meta.dirname, "..", "src");

describe("catalog never touches the network", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("lists, inspects and instantiates every template with fetch and sockets disabled", () => {
		const fetchSpy = vi.fn(() => {
			throw new Error("network access attempted");
		});
		vi.stubGlobal("fetch", fetchSpy);
		const ids = listTemplates().map((t) => t.id);
		for (const id of ids) {
			getTemplate(id);
			instantiateTemplate(id, { projectSlug: "demo", nodeId: "nod_1" });
		}
		buildDatabaseSpec({
			engine: "postgres",
			version: databaseCatalog.postgres.defaultVersion,
			nodeId: "n",
			databaseName: "app",
			username: "app",
			volumeGiB: 1,
			memoryMiB: 256,
		});
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("runtime sources import no networking module", () => {
		for (const file of readdirSync(srcDir).filter((f) => f.endsWith(".ts"))) {
			const text = readFileSync(join(srcDir, file), "utf8");
			expect(text, file).not.toMatch(
				/\bfetch\s*\(|node:(http|https|net|tls|dns|dgram|child_process)|from "undici"|XMLHttpRequest|WebSocket/,
			);
		}
	});
});
