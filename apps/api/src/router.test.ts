import { isPermission } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { byPath, codeOf, createHarness, type Harness, listProcedures } from "../test/harness";
import { authedProcedure, metaKinds, router } from "./trpc";

const procedures = listProcedures();

/** Public endpoints are an explicit allowlist: adding one must be a deliberate edit of this test. */
const PUBLIC_ALLOWLIST = [
	"branding.get",
	"org.invitationPreview",
	"org.registerWithInvitation",
	"passwordReset.check",
	"passwordReset.redeem",
	"setup.complete",
	"setup.status",
	"sso.providers",
	"system.version",
];

describe("route wiring", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await createHarness();
	});
	afterAll(async () => {
		await h.close();
	});

	it("enumerates the contract router names", () => {
		const roots = new Set(procedures.map((p) => p.path.split(".")[0]));
		for (const name of [
			"setup",
			"me",
			"org",
			"role",
			"project",
			"environment",
			"service",
			"secret",
			"audit",
			"settings",
			"logs",
			"system",
		]) {
			expect(roots.has(name), name).toBe(true);
		}
		expect(procedures.length).toBeGreaterThan(40);
	});

	it("every procedure declares exactly one valid access meta", () => {
		for (const { path, meta } of procedures) {
			expect(metaKinds(meta), `${path} must declare perm | public | authenticated`).toBe(1);
			if (meta?.perm)
				expect(
					isPermission(`${meta.perm[0]}:${meta.perm[1]}`),
					`${path} declares an unknown permission`,
				).toBe(true);
		}
	});

	it("public procedures are exactly the reviewed allowlist", () => {
		const publics = procedures
			.filter((p) => p.meta?.public)
			.map((p) => p.path)
			.sort();
		expect(publics).toEqual(PUBLIC_ALLOWLIST);
	});

	it("rejects unauthenticated callers on every non-public procedure", async () => {
		const failures: string[] = [];
		for (const { path, meta } of procedures) {
			if (meta?.public) continue;
			const fn = byPath<(input?: unknown) => Promise<unknown>>(h.anon, path);
			const code = await codeOf(() => fn({}));
			if (code !== "UNAUTHORIZED") failures.push(`${path} -> ${code}`);
		}
		expect(failures).toEqual([]);
	});

	it("fails closed when a procedure carries conflicting access meta", async () => {
		const broken = router({ x: authedProcedure.meta({ public: true }).query(() => "leak") });
		const caller = (await import("./trpc")).createCallerFactory(broken)(() => h.contextFor({}));
		expect(await codeOf(() => caller.x())).toBe("INTERNAL_SERVER_ERROR");
	});
});
