import { deflateSync } from "node:zlib";
import { auditLog, instanceSetting } from "@wcws/db";
import { DEFAULT_BRANDING } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, BASE_URL, codeOf, createHarness, type Harness } from "../../../test/harness";
import { BRANDING_ASSET_CSP } from "./http";

function png(width = 16, height = 16): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const head = Buffer.alloc(8);
		head.writeUInt32BE(data.length, 0);
		head.write(type, 4, "latin1");
		return Buffer.concat([head, data, Buffer.alloc(4)]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(Buffer.alloc(1 + width * 3))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z" fill="#3ddc97"/></svg>`;
const b64 = (data: Buffer | string) => Buffer.from(data).toString("base64");

describe("branding", () => {
	let h: Harness;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let second: Actor;
	let orgId: string;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("First org");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		second = await h.addUser(await h.createOrg("Second org"), "owner");
	});
	afterAll(async () => {
		await h.close();
	});

	const settings = (over: Record<string, unknown> = {}) => ({ ...DEFAULT_BRANDING, ...over });
	const asset = (kind: string, path = "") =>
		h.app.request(`/api/branding/${kind}${path}`, {
			headers: { "x-forwarded-for": "203.0.113.50" },
		});

	it("serves defaults, with no secrets, to anyone before they sign in", async () => {
		const result = await h.anon.branding.get();
		expect(result).toEqual({ ...DEFAULT_BRANDING, logoUrl: null, faviconUrl: null });
		expect(Object.keys(result).sort()).toEqual(
			[
				"accentColor",
				"faviconUrl",
				"footerLinks",
				"hidePoweredBy",
				"loginHeadline",
				"loginSubtitle",
				"logoUrl",
				"productName",
			].sort(),
		);
	});

	it("is cacheable on its own and never when batched with anything else", async () => {
		const single = await h.app.request("/api/trpc/branding.get");
		expect(single.status).toBe(200);
		expect(single.headers.get("cache-control")).toBe("public, max-age=60");
		const batched = await h.app.request("/api/trpc/branding.get,setup.status?batch=1&input=%7B%7D");
		expect(batched.status).toBe(200);
		expect(batched.headers.get("cache-control")).toBe("no-store");
		const other = await h.app.request("/api/trpc/setup.status");
		expect(other.headers.get("cache-control")).toBe("no-store");
	});

	it("lets owners and admins change it, audited, and nobody else", async () => {
		const next = settings({
			productName: "Acme Cloud",
			accentColor: "#3DF",
			loginHeadline: "Welcome back",
			loginSubtitle: "Sign in to deploy",
			footerLinks: [{ label: "Status", url: "https://status.acme.example/" }],
			hidePoweredBy: true,
		});
		const saved = await owner.caller.branding.update(next);
		expect(saved).toMatchObject({
			productName: "Acme Cloud",
			accentColor: "#33ddff",
			hidePoweredBy: true,
		});
		expect(await h.anon.branding.get()).toMatchObject({
			productName: "Acme Cloud",
			accentColor: "#33ddff",
			footerLinks: [{ label: "Status", url: "https://status.acme.example/" }],
		});
		expect(await codeOf(() => admin.caller.branding.update(next))).toBe("OK");
		for (const actor of [developer, viewer]) {
			expect(await codeOf(() => actor.caller.branding.update(next))).toBe("FORBIDDEN");
			expect(
				await codeOf(() => actor.caller.branding.uploadAsset({ kind: "logo", data: b64(png()) })),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => actor.caller.branding.removeAsset({ kind: "logo" }))).toBe(
				"FORBIDDEN",
			);
		}
		expect(await codeOf(() => h.anon.branding.update(next))).toBe("UNAUTHORIZED");
		const entries = await h.db.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, "branding.update"));
		expect(entries.length).toBeGreaterThanOrEqual(2);
		expect(entries[0]?.metadata.changed).toEqual(
			expect.arrayContaining(["productName", "accentColor", "footerLinks"]),
		);
	});

	it("reads settings for viewers and says who may edit", async () => {
		expect((await viewer.caller.branding.manage()).editable).toBe(true);
		expect((await second.caller.branding.manage()).editable).toBe(false);
		expect(await codeOf(() => h.anon.branding.manage())).toBe("UNAUTHORIZED");
	});

	it("keeps another organization from changing what the sign-in page shows", async () => {
		expect(
			await codeOf(() => second.caller.branding.update(settings({ productName: "Hijacked" }))),
		).toBe("FORBIDDEN");
		expect(
			await codeOf(() => second.caller.branding.uploadAsset({ kind: "logo", data: b64(png()) })),
		).toBe("FORBIDDEN");
		expect(await codeOf(() => second.caller.branding.removeAsset({ kind: "logo" }))).toBe(
			"FORBIDDEN",
		);
		expect((await h.anon.branding.get()).productName).not.toBe("Hijacked");
	});

	it("validates every field", async () => {
		const bad: Record<string, unknown>[] = [
			{ productName: "" },
			{ productName: "x".repeat(41) },
			{ productName: "<b>Acme</b>" },
			{ productName: "Acme\u0000" },
			{ accentColor: "red" },
			{ accentColor: "#12" },
			{ accentColor: "#gggggg" },
			{ accentColor: "#101010" },
			{ accentColor: "#000000" },
			{ loginHeadline: "<script>" },
			{ loginHeadline: "x".repeat(121) },
			{ loginSubtitle: "x".repeat(241) },
			{ footerLinks: [{ label: "x", url: "http://insecure.example" }] },
			{ footerLinks: [{ label: "x", url: "javascript:alert(1)" }] },
			{ footerLinks: [{ label: "x", url: "https://user:pw@example.com" }] },
			{ footerLinks: [{ label: "<x>", url: "https://example.com" }] },
			{
				footerLinks: Array.from({ length: 6 }, (_, i) => ({
					label: `l${i}`,
					url: "https://example.com",
				})),
			},
		];
		for (const over of bad) {
			expect(await codeOf(() => owner.caller.branding.update(settings(over) as never))).toBe(
				"BAD_REQUEST",
			);
		}
		expect(
			await codeOf(() => owner.caller.branding.update(settings({ accentColor: null }) as never)),
		).toBe("OK");
		expect(
			await codeOf(() =>
				owner.caller.branding.update(settings({ accentColor: "#3ddc97" }) as never),
			),
		).toBe("OK");
	});

	it("falls back to the built-in accent when a stored one is no longer usable", async () => {
		await owner.caller.branding.update(settings({ accentColor: "#3ddc97" }));
		await h.db.db
			.update(instanceSetting)
			.set({ value: { ...settings(), accentColor: "#101010" } })
			.where(
				and(eq(instanceSetting.organizationId, orgId), eq(instanceSetting.key, "org.branding")),
			);
		expect((await h.anon.branding.get()).accentColor).toBeNull();
		await h.db.db
			.update(instanceSetting)
			.set({ value: { nonsense: true } })
			.where(
				and(eq(instanceSetting.organizationId, orgId), eq(instanceSetting.key, "org.branding")),
			);
		expect(await h.anon.branding.get()).toMatchObject({
			productName: DEFAULT_BRANDING.productName,
			accentColor: null,
		});
	});

	describe("assets", () => {
		it("stores a PNG logo and serves it with a fixed type, nosniff and a locked-down CSP", async () => {
			const out = await owner.caller.branding.uploadAsset({ kind: "logo", data: b64(png()) });
			expect(out).toMatchObject({ kind: "logo", contentType: "image/png" });
			const url = (await h.anon.branding.get()).logoUrl ?? "";
			expect(url).toMatch(/^\/api\/branding\/logo\?v=[0-9a-f]{16}$/);
			const res = await asset("logo", url.slice(url.indexOf("?")));
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("image/png");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(res.headers.get("content-security-policy")).toBe(BRANDING_ASSET_CSP);
			expect(BRANDING_ASSET_CSP).toContain("default-src 'none'; img-src 'self'");
			expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
			expect(Buffer.from(await res.arrayBuffer()).equals(png())).toBe(true);
		});

		it("revalidates when the version is missing or stale, and answers If-None-Match with 304", async () => {
			const stale = await asset("logo", "?v=0000000000000000");
			expect(stale.headers.get("cache-control")).toBe("no-cache");
			const etag = stale.headers.get("etag") ?? "";
			expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
			const again = await h.app.request("/api/branding/logo", {
				headers: { "if-none-match": etag, "x-forwarded-for": "203.0.113.51" },
			});
			expect(again.status).toBe(304);
			expect(again.headers.get("content-security-policy")).toBe(BRANDING_ASSET_CSP);
		});

		it("never serves anything for an unknown kind, a path trick or a missing asset", async () => {
			expect((await asset("nope")).status).toBe(404);
			expect((await asset("favicon")).status).toBe(404);
			expect((await asset("..%2Flogo")).status).toBe(404);
			expect((await asset("logo%00")).status).toBe(404);
		});

		it("sanitizes an SVG before it is stored and serves it as an image with the same protections", async () => {
			const dirty = `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><!-- hi --><path d="M0 0h10v10H0z" fill="#3ddc97"/></svg>`;
			await owner.caller.branding.uploadAsset({ kind: "favicon", data: b64(dirty) });
			const res = await asset("favicon");
			expect(res.headers.get("content-type")).toBe("image/svg+xml");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(res.headers.get("content-security-policy")).toBe(BRANDING_ASSET_CSP);
			const body = await res.text();
			expect(body).not.toContain("<?xml");
			expect(body).not.toContain("hi");
			expect(body).toContain("<path");
			// A clean SVG is stored as it is serialized again.
			await owner.caller.branding.uploadAsset({ kind: "favicon", data: b64(SVG) });
			expect(await (await asset("favicon")).text()).toBe(
				SVG.replace('fill="#3ddc97"/>', 'fill="#3ddc97"/>'),
			);
		});

		it("refuses hostile files and leaves the stored asset untouched", async () => {
			const before = await (await asset("favicon")).text();
			const hostile = [
				`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
				`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`,
				`<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>`,
				`<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>`,
				"<html><script>alert(1)</script></html>",
				Buffer.concat([png(), Buffer.from("<script>alert(1)</script>")]),
			];
			for (const file of hostile) {
				expect(
					await codeOf(() =>
						owner.caller.branding.uploadAsset({ kind: "favicon", data: b64(file) }),
					),
				).toBe("BAD_REQUEST");
			}
			expect(await (await asset("favicon")).text()).toBe(before);
		});

		it("refuses files that are too large, not base64, or for another kind", async () => {
			expect(
				await codeOf(() =>
					owner.caller.branding.uploadAsset({
						kind: "logo",
						data: b64(Buffer.alloc(300 * 1024, 1)),
					}),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.branding.uploadAsset({ kind: "logo", data: "not base64!!" }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => owner.caller.branding.uploadAsset({ kind: "logo", data: "abc" })),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.branding.uploadAsset({ kind: "banner" as never, data: b64(png()) }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => owner.caller.branding.uploadAsset({ kind: "logo", data: "" })),
			).toBe("BAD_REQUEST");
		});

		it("changes the URL when the file changes and removes it on request, audited", async () => {
			const first = (await h.anon.branding.get()).logoUrl;
			await owner.caller.branding.uploadAsset({ kind: "logo", data: b64(png(32, 32)) });
			expect((await h.anon.branding.get()).logoUrl).not.toBe(first);
			await owner.caller.branding.removeAsset({ kind: "logo" });
			expect((await h.anon.branding.get()).logoUrl).toBeNull();
			expect((await asset("logo")).status).toBe(404);
			const actions = (await h.db.db.select().from(auditLog)).map((r) => r.action);
			expect(actions).toEqual(
				expect.arrayContaining(["branding.asset_update", "branding.asset_delete"]),
			);
			const entry = (
				await h.db.db.select().from(auditLog).where(eq(auditLog.action, "branding.asset_update"))
			)[0];
			expect(entry?.metadata).toMatchObject({
				kind: expect.any(String),
				contentType: expect.any(String),
				sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
			});
		});

		it("is not reachable through a cross-origin form post or without being asked for by GET", async () => {
			const res = await h.app.request("/api/branding/logo", {
				method: "POST",
				headers: { origin: "https://evil.example", cookie: "a=b" },
			});
			expect(res.status).toBe(403);
			expect(BASE_URL).toContain("localhost");
		});
	});
});
