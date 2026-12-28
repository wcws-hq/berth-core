import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { K8sRuntime } from "../src/index";
import {
	clusterAvailable,
	createRuntime,
	deleteScope,
	desiredWorkload,
	eventually,
	hooks,
	hostFor,
	newScope,
	suiteTitle,
	WHOAMI,
	whoamiName,
} from "./helpers";

const run = promisify(execFile);
const LOCAL_IMAGE = "localhost:5001/wcws/whoami:registry-test";

async function registryUp(): Promise<boolean> {
	try {
		const res = await fetch("http://127.0.0.1:5001/v2/", { signal: AbortSignal.timeout(2000) });
		return res.ok;
	} catch {
		return false;
	}
}

const available = clusterAvailable && (await registryUp());

describe.skipIf(!available)(
	suiteTitle("kind pulls images from the local registry wcws-registry on localhost:5001"),
	() => {
		const scope = newScope();
		let rt: K8sRuntime;

		beforeAll(async () => {
			rt = await createRuntime();
			await run("docker", ["pull", WHOAMI]);
			await run("docker", ["tag", WHOAMI, LOCAL_IMAGE]);
			await run("docker", ["push", LOCAL_IMAGE]);
		});
		afterAll(async () => {
			await deleteScope(scope);
			await run("docker", ["rmi", LOCAL_IMAGE]).catch(() => undefined);
		});

		it("runs a workload whose image only exists in the local registry", async () => {
			const host = hostFor(scope, "fromreg");
			const d = desiredWorkload(scope, "fromreg", {
				image: LOCAL_IMAGE,
				spec: { domains: [{ host, port: 8080, https: false }] },
			});
			const status = await rt.apply(d, hooks().hooks);
			expect(status.phase).toBe("running");
			await eventually(async () => (await whoamiName(host)) === "fromreg", {
				what: "workload from local registry",
			});
		});
	},
);
