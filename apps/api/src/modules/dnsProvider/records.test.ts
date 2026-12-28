import { auditLog, dnsProvider, enrollToken, instanceSetting, node } from "@wcws/db";
import { AppError, type DnsFixResult, LOCAL_NODE_SETTING_KEY } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { RateLimiter } from "../../rate-limit";
import { type OutboundFetch, setOutboundFetch } from "../../safe-fetch";
import {
	closeWorld,
	createService,
	createWorld,
	logLines,
	runningStatus,
	until,
	type World,
	waitForDeployment,
} from "../deploy/testing";
import { installHub } from "../gateway/hub";

// The validator rejects documentation ranges. Use a public resolver in this offline mock.
const SERVER = "1.1.1.1";
const OTHER = "192.0.2.2";
const TOKEN_A = "cf-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TOKEN_B = "cf-token-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

type Rec = { id: string; type: string; name: string; content: string; proxied?: boolean };
type Call = { method: string; path: string; token: string; body: Record<string, unknown> | null };

/** The slice of the Cloudflare API Berth uses, with what each token can see and a record store per zone. */
class FakeCloudflare {
	visible = new Map<string, string[]>();
	records = new Map<string, Rec[]>();
	calls: Call[] = [];
	mode: "ok" | "forbidden" | "nonjson" | "down" | "failed-write" = "ok";
	private next = 1;

	zone(name: string, tokens: string[], records: Omit<Rec, "id">[] = []): void {
		for (const t of tokens) this.visible.set(t, [...(this.visible.get(t) ?? []), name]);
		this.records.set(
			name,
			records.map((r) => ({ ...r, id: `rec-${this.next++}` })),
		);
	}

	reset(): void {
		this.visible.clear();
		this.records.clear();
		this.calls = [];
		this.mode = "ok";
	}

	writes = (): Call[] => this.calls.filter((c) => c.method !== "GET");

	fetch: OutboundFetch = async (req) => {
		const token = (req.headers?.authorization ?? "").replace(/^Bearer /, "");
		const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : null;
		const method = req.method ?? "GET";
		this.calls.push({ method, path: req.url.pathname + req.url.search, token, body });
		if (req.url.hostname !== "api.cloudflare.com") throw new Error("unexpected host");
		if (this.mode === "down")
			throw new AppError("RUNTIME_ERROR", "The server could not be reached.");
		if (this.mode === "forbidden")
			return json(403, { success: false, errors: [{ message: "Authentication error" }] });
		if (this.mode === "nonjson")
			return { status: 200, headers: {}, body: "<html>maintenance</html>" };
		const path = req.url.pathname.replace("/client/v4", "");
		if (method === "GET" && path === "/zones") {
			const name = req.url.searchParams.get("name") ?? "";
			const seen = (this.visible.get(token) ?? []).includes(name);
			return ok(seen ? [{ id: `zone-${name}`, name }] : []);
		}
		const m = /^\/zones\/zone-([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(path);
		const zoneName = m?.[1] ?? "";
		const list = this.records.get(zoneName);
		if (!m || !list || !(this.visible.get(token) ?? []).includes(zoneName)) {
			return json(404, { success: false, errors: [{ message: "Zone not found" }] });
		}
		if (method === "GET") {
			const name = req.url.searchParams.get("name");
			return ok(list.filter((r) => r.name === name));
		}
		if (this.mode === "failed-write") {
			return json(400, {
				success: false,
				errors: [{ message: "A record with that host already exists. (81058)" }],
			});
		}
		if (method === "POST" && body) {
			const rec: Rec = {
				id: `rec-${this.next++}`,
				type: String(body.type),
				name: String(body.name),
				content: String(body.content),
				proxied: body.proxied === true,
			};
			list.push(rec);
			return ok(rec);
		}
		if (method === "PATCH" && body) {
			const rec = list.find((r) => r.id === m[2]);
			if (!rec) return json(404, { success: false, errors: [{ message: "Record not found" }] });
			rec.content = String(body.content);
			return ok(rec);
		}
		throw new Error(`unexpected request ${method} ${path}`);
	};
}

const ok = (result: unknown) => json(200, { success: true, errors: [], result });
const json = (status: number, body: unknown) => ({
	status,
	headers: {},
	body: JSON.stringify(body),
});

describe("automatic DNS records", () => {
	let h: Harness;
	let cf: FakeCloudflare;
	let owner: Actor;
	let viewer: Actor;
	let noProviders: Actor;
	let outsider: Actor;
	let orgId: string;
	let envId: string;
	let nodeId: string;
	let counter = 0;

	const host = () => `site${++counter}.example.test`;
	const domain = (name: string) => ({ host: name, port: 80, path: "/", https: false });
	const provider = (name: string, token: string) =>
		owner.caller.dnsProvider.create({ name, kind: "cloudflare", credentials: { apiToken: token } });
	const mk = async (domains: string[], over: Record<string, unknown> = {}) =>
		owner.caller.service.create({
			environmentId: envId,
			name: `svc-${++counter}`,
			spec: sampleSpec(nodeId, { domains: domains.map(domain), ...over }),
		});
	const saved = async (domains: string[], over: Record<string, unknown> = {}) =>
		(await mk(domains, over)).id;
	const audits = async (action = "service.fix_dns") =>
		h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, action), eq(auditLog.organizationId, orgId)));

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Dns");
		owner = await h.addUser(orgId, "owner");
		viewer = await h.addUser(orgId, "viewer");
		const noRead = await h.addCustomRole(orgId, ["service:read", "service:update"], "no-dns");
		noProviders = await h.addUser(orgId, noRead, "nodns");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		nodeId = await h.addNode(orgId);
		await h.db.db
			.update(node)
			.set({ info: { connectedFrom: SERVER } })
			.where(eq(node.id, nodeId));
		const project = await owner.caller.project.create({ name: "Storefront" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
		cf = new FakeCloudflare();
		setOutboundFetch(cf.fetch);
		// No real name servers: a lookup answers nothing, as a domain with no record does.
		h.deps.dns = { resolve4: async () => [], resolve6: async () => [] } as never;
	});
	afterAll(async () => {
		setOutboundFetch(null);
		await h.close();
	});
	beforeEach(async () => {
		cf.reset();
		h.deps.limiter = new RateLimiter();
		await h.db.db.delete(dnsProvider);
	});

	describe("what a fix would do", () => {
		// Saving a service must not create the record these tests look at first.
		beforeEach(async () => {
			await owner.caller.settings.update({ autoDnsRecords: false });
		});

		it("offers to create a missing record, proxied, and says exactly what it will do", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			const { fix } = await owner.caller.service.checkDomain({ id, host: name });

			expect(fix).toMatchObject({
				state: "ready",
				action: "create",
				providerName: "main",
				current: null,
				expected: SERVER,
				summary: `Create A record ${name} to ${SERVER}, proxied`,
			});
			expect(cf.writes()).toEqual([]);
		});

		it("offers to change a record that points elsewhere and keeps its proxied flag in the summary", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A], [{ type: "A", name, content: OTHER, proxied: true }]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			const { fix } = await owner.caller.service.checkDomain({ id, host: name });

			expect(fix).toMatchObject({
				state: "ready",
				action: "update",
				current: { content: OTHER, proxied: true },
				summary: `Change A record ${name} from ${OTHER} to ${SERVER}, proxied`,
			});
		});

		it("says in sync when the record already points at the server, even though the name resolves to Cloudflare", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A], [{ type: "A", name, content: SERVER, proxied: true }]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			const { fix } = await owner.caller.service.checkDomain({ id, host: name });

			expect(fix).toMatchObject({ state: "in_sync", current: { content: SERVER, proxied: true } });
		});

		it("leaves a name with a CNAME, an AAAA or several A records alone and says why", async () => {
			const cname = host();
			const aaaa = host();
			const many = host();
			cf.zone(
				"example.test",
				[TOKEN_A],
				[
					{ type: "CNAME", name: cname, content: "elsewhere.example.net", proxied: true },
					{ type: "AAAA", name: aaaa, content: "2001:db8::1", proxied: false },
					{ type: "A", name: many, content: OTHER },
					{ type: "A", name: many, content: "192.0.2.3" },
				],
			);
			await provider("main", TOKEN_A);
			const ids = await Promise.all([saved([cname]), saved([aaaa]), saved([many])]);

			const fixes = await Promise.all(
				[cname, aaaa, many].map(
					async (n, i) =>
						(await owner.caller.service.checkDomain({ id: ids[i] ?? "", host: n })).fix,
				),
			);

			expect(fixes.map((f) => f?.state)).toEqual(["conflict", "conflict", "conflict"]);
			expect(fixes[0]?.message).toMatch(/CNAME record/);
			expect(fixes[1]?.message).toMatch(/AAAA record/);
			expect(fixes[2]?.message).toMatch(/2 A records/);
			expect(fixes.every((f) => f?.action === null && f?.summary === null)).toBe(true);
		});

		it("ignores TXT and MX records on the same name", async () => {
			const name = host();
			cf.zone(
				"example.test",
				[TOKEN_A],
				[
					{ type: "TXT", name, content: "v=spf1 -all" },
					{ type: "MX", name, content: "mail.example.net" },
				],
			);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			expect((await owner.caller.service.checkDomain({ id, host: name })).fix?.state).toBe("ready");
		});

		it("asks the token that sees the longest matching zone", async () => {
			const name = `shop.${host()}`.replace("shop.site", "shop.sub.site");
			cf.zone("example.test", [TOKEN_A]);
			const inner = name.split(".").slice(1).join(".");
			cf.zone(inner, [TOKEN_B]);
			await provider("a-parent", TOKEN_A);
			await provider("b-inner", TOKEN_B);
			const id = await saved([name]);

			const { fix } = await owner.caller.service.checkDomain({ id, host: name });
			expect(fix?.providerName).toBe("b-inner");

			await owner.caller.service.fixDomainDns({ id, host: name });
			const posts = cf.writes();
			expect(posts).toHaveLength(1);
			expect(posts[0]).toMatchObject({
				method: "POST",
				token: TOKEN_B,
				path: `/client/v4/zones/zone-${inner}/dns_records`,
			});
		});

		it("says when no token is saved, when none can see the zone, and when only other kinds are saved", async () => {
			const name = host();
			const id = await saved([name]);
			expect((await owner.caller.service.checkDomain({ id, host: name })).fix).toMatchObject({
				state: "no_provider",
				message:
					"Add a Cloudflare token in Settings, DNS providers and Berth can set this record for you.",
			});

			cf.zone("elsewhere.test", [TOKEN_A]);
			await provider("blind", TOKEN_A);
			const blind = (await owner.caller.service.checkDomain({ id, host: name })).fix;
			expect(blind?.state).toBe("no_provider");
			expect(blind?.message).toMatch(/None of your Cloudflare tokens can see the DNS zone/);
		});

		it("says automatic DNS is Cloudflare only when the saved providers are of another kind", async () => {
			const solo = await h.createOrg("Route53 only");
			const user = await h.addUser(solo, "owner");
			const node53 = await h.addNode(solo);
			await h.db.db
				.update(node)
				.set({ info: { connectedFrom: SERVER } })
				.where(eq(node.id, node53));
			const project = await user.caller.project.create({ name: "P" });
			const env = await user.caller.environment.create({ projectId: project.id, name: "E" });
			await user.caller.dnsProvider.create({
				name: "aws",
				kind: "route53",
				credentials: {
					accessKeyId: "AKIAEXAMPLE12345",
					secretAccessKey: "secretsecretsecretsecret",
					region: "us-east-1",
				},
			});
			const name = host();
			const created = await user.caller.service.create({
				environmentId: env.id,
				name: "s",
				spec: sampleSpec(node53, { domains: [domain(name)] }),
			});

			const { fix } = await user.caller.service.checkDomain({ id: created.id, host: name });

			expect(fix).toMatchObject({
				state: "unsupported",
				message: expect.stringMatching(/available for Cloudflare/),
			});
			expect(cf.calls).toHaveLength(0);
		});

		it("does not touch a host that is not on the saved service", async () => {
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([host()]);

			const { fix } = await owner.caller.service.checkDomain({
				id,
				host: "someone-elses.example.test",
			});

			expect(fix?.state).toBe("unsaved");
			expect(cf.calls).toHaveLength(0);
		});

		it("refuses to set a record to a private address or an unknown one, without asking Cloudflare", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);
			for (const info of [
				{ connectedFrom: "10.0.0.5" },
				{},
				{ connectedFrom: "2606:4700::1111" },
			]) {
				await h.db.db.update(node).set({ info }).where(eq(node.id, nodeId));
				const { fix } = await owner.caller.service.checkDomain({ id, host: name });
				expect(fix?.state).toBe("error");
				expect(fix?.message).toMatch(/public IPv4 address/);
			}
			await h.db.db
				.update(node)
				.set({ info: { connectedFrom: SERVER } })
				.where(eq(node.id, nodeId));
			expect(cf.calls.filter((c) => c.path.includes("dns_records"))).toHaveLength(0);
		});

		it("shows plain errors for a rejected token, an unreadable answer and an unreachable Cloudflare, never the token", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);
			const messages: string[] = [];
			for (const mode of ["forbidden", "nonjson", "down"] as const) {
				cf.mode = mode;
				const { fix } = await owner.caller.service.checkDomain({ id, host: name });
				expect(fix?.state).toBe("error");
				messages.push(fix?.message ?? "");
			}
			expect(messages[0]).toMatch(/rejected the token \(HTTP 403\).*Zone: DNS: Edit/);
			expect(messages[1]).toMatch(/not its API response/);
			expect(messages[2]).toMatch(/could not be reached/);
			expect(messages.join(" ")).not.toContain(TOKEN_A);
		});

		it("shows the plan only to people who may read DNS providers", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			expect((await noProviders.caller.service.checkDomain({ id, host: name })).fix).toBeNull();
			expect((await viewer.caller.service.checkDomain({ id, host: name })).fix?.state).toBe(
				"ready",
			);
		});
	});

	describe("the one-click fix", () => {
		beforeEach(async () => {
			await owner.caller.settings.update({ autoDnsRecords: false });
		});

		it("creates the record as an A record that is proxied and marked as Berth's, and audits it without the token", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			const { results } = await owner.caller.service.fixDomainDns({ id, host: name });

			expect(results).toEqual([
				expect.objectContaining({
					host: name,
					outcome: "created",
					providerName: "main",
					before: null,
					after: { content: SERVER, proxied: true },
				}),
			]);
			expect(cf.writes()).toEqual([
				{
					method: "POST",
					token: TOKEN_A,
					path: "/client/v4/zones/zone-example.test/dns_records",
					body: {
						type: "A",
						name,
						content: SERVER,
						ttl: 1,
						proxied: true,
						comment: "Set by Berth",
					},
				},
			]);
			const entry = (await audits()).find((a) => a.resourceId === id);
			expect(entry?.metadata).toMatchObject({
				host: name,
				automatic: false,
				provider: "main",
				before: null,
				after: { content: SERVER, proxied: true },
			});
			expect(JSON.stringify([results, await audits()])).not.toContain(TOKEN_A);
		});

		it("changes only the address of an existing record, keeps it DNS-only if it was, and never deletes", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A], [{ type: "A", name, content: OTHER, proxied: false }]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			const { results } = await owner.caller.service.fixDomainDns({ id, host: name });

			expect(results[0]).toMatchObject({
				outcome: "updated",
				before: { content: OTHER, proxied: false },
				after: { content: SERVER, proxied: false },
			});
			expect(cf.writes().map((c) => [c.method, c.body])).toEqual([["PATCH", { content: SERVER }]]);
			expect(cf.calls.some((c) => c.method === "DELETE")).toBe(false);
			const entry = (await audits()).find((a) => a.resourceId === id);
			expect(entry?.metadata).toMatchObject({
				before: { content: OTHER },
				after: { content: SERVER },
			});
		});

		it("changes nothing when the record is already right", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A], [{ type: "A", name, content: SERVER, proxied: true }]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			const { results } = await owner.caller.service.fixDomainDns({ id, host: name });

			expect(results[0]?.outcome).toBe("unchanged");
			expect(cf.writes()).toEqual([]);
		});

		it("refuses a conflict and writes nothing", async () => {
			const name = host();
			cf.zone(
				"example.test",
				[TOKEN_A],
				[{ type: "CNAME", name, content: "elsewhere.example.net", proxied: true }],
			);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			const { results } = await owner.caller.service.fixDomainDns({ id, host: name });

			expect(results[0]).toMatchObject({
				outcome: "skipped",
				message: expect.stringMatching(/CNAME record/),
			});
			expect(cf.writes()).toEqual([]);
			expect((await audits()).filter((a) => a.resourceId === id)).toHaveLength(0);
		});

		it("reports a refused write as failed, with Cloudflare's reason, and does not audit a change that did not happen", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);
			cf.mode = "failed-write";

			const { results } = await owner.caller.service.fixDomainDns({ id, host: name });

			expect(results[0]).toMatchObject({
				outcome: "failed",
				message: expect.stringContaining("already exists"),
			});
			expect((await audits()).filter((a) => a.resourceId === id)).toHaveLength(0);
		});

		it("fixes the www counterpart together with the host, in either direction, when the service redirects www", async () => {
			const bare = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([bare], { wwwRedirect: "to-root" });

			const { results } = await owner.caller.service.fixDomainDns({ id, host: bare });
			expect(results.map((r: DnsFixResult) => [r.host, r.outcome])).toEqual([
				[bare, "created"],
				[`www.${bare}`, "created"],
			]);

			cf.reset();
			cf.zone(
				"example.test",
				[TOKEN_A],
				[{ type: "A", name: bare, content: SERVER, proxied: true }],
			);
			const again = await owner.caller.service.fixDomainDns({ id, host: `www.${bare}` });
			expect(again.results.map((r: DnsFixResult) => [r.host, r.outcome])).toEqual([
				[`www.${bare}`, "created"],
				[bare, "unchanged"],
			]);
		});

		it("does not touch the www name when the service has no www redirect", async () => {
			const bare = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([bare]);

			expect(
				await codeOf(() => owner.caller.service.fixDomainDns({ id, host: `www.${bare}` })),
			).toBe("BAD_REQUEST");
			const { results } = await owner.caller.service.fixDomainDns({ id, host: bare });
			expect(results).toHaveLength(1);
		});

		it("refuses a name that is not a domain of the service, so a zone cannot be edited through it", async () => {
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([host()]);

			expect(
				await codeOf(() => owner.caller.service.fixDomainDns({ id, host: "mail.example.test" })),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => owner.caller.service.fixDomainDns({ id, host: "*.example.test" })),
			).toBe("BAD_REQUEST");
			expect(cf.calls).toHaveLength(0);
		});

		it("names a wildcard record `*.base` in the zone of its base", async () => {
			const base = host();
			cf.zone("example.test", [TOKEN_A]);
			await owner.caller.settings.update({ acmeEmail: "ops@example.com" });
			const dns = await provider("main", TOKEN_A);
			const id = await saved([], {
				domains: [
					{
						host: `*.${base}`,
						port: 80,
						path: "/",
						https: true,
						wildcard: true,
						dnsProviderId: dns.id,
					},
				],
			});

			const { results } = await owner.caller.service.fixDomainDns({ id, host: `*.${base}` });

			expect(results[0]).toMatchObject({ host: `*.${base}`, outcome: "created" });
			expect(cf.writes()[0]?.body).toMatchObject({ name: `*.${base}` });
		});

		it("needs service:update and DNS provider read, is scoped to the organization and is rate limited", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			const id = await saved([name]);

			expect(await codeOf(() => viewer.caller.service.fixDomainDns({ id, host: name }))).toBe(
				"FORBIDDEN",
			);
			expect(await codeOf(() => noProviders.caller.service.fixDomainDns({ id, host: name }))).toBe(
				"FORBIDDEN",
			);
			expect(await codeOf(() => outsider.caller.service.fixDomainDns({ id, host: name }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => h.anon.service.fixDomainDns({ id, host: name }))).toBe(
				"UNAUTHORIZED",
			);
			expect(cf.writes()).toEqual([]);
			const codes: string[] = [];
			for (let i = 0; i < 22; i++)
				codes.push(await codeOf(() => owner.caller.service.fixDomainDns({ id, host: name })));
			expect(codes.at(-1)).toBe("TOO_MANY_REQUESTS");
		});
	});

	describe("automatic mode", () => {
		beforeEach(async () => {
			await owner.caller.settings.update({ autoDnsRecords: true });
		});

		it("creates a missing record when a service is saved, tells the user and audits it as automatic", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);

			const created = await mk([name]);

			expect(created.dnsNotes).toEqual([
				expect.objectContaining({ host: name, outcome: "created" }),
			]);
			expect(cf.writes()).toHaveLength(1);
			const entry = (await audits()).find((a) => a.resourceId === created.id);
			expect(entry?.metadata).toMatchObject({
				host: name,
				automatic: true,
				after: { content: SERVER, proxied: true },
			});
			expect(JSON.stringify(await audits())).not.toContain(TOKEN_A);
		});

		it("also creates the www record of a saved service that redirects www", async () => {
			const bare = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);

			const created = await mk([bare], { wwwRedirect: "to-root" });

			expect(created.dnsNotes.map((n) => n.host).sort()).toEqual([bare, `www.${bare}`].sort());
		});

		it("never changes a record that points elsewhere, because another site may use it", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A], [{ type: "A", name, content: OTHER, proxied: true }]);
			await provider("main", TOKEN_A);

			const created = await mk([name]);
			const updated = await owner.caller.service.update({
				id: created.id,
				spec: sampleSpec(nodeId, { domains: [domain(name)], replicas: 2 }),
			});

			expect(created.dnsNotes).toEqual([]);
			expect(updated.dnsNotes).toEqual([]);
			expect(cf.writes()).toEqual([]);
		});

		it("does nothing for an organization that turned it off, and does not ask Cloudflare", async () => {
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			await owner.caller.settings.update({ autoDnsRecords: false });
			try {
				const created = await mk([host()]);
				expect(created.dnsNotes).toEqual([]);
				expect(cf.calls).toHaveLength(0);
			} finally {
				await owner.caller.settings.update({ autoDnsRecords: true });
			}
		});

		it("is on by default", async () => {
			expect((await owner.caller.settings.get()).autoDnsRecords).toBe(true);
		});

		it("never blocks the save: a failing provider becomes a warning on the saved service", async () => {
			const name = host();
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);
			cf.mode = "forbidden";

			const created = await mk([name]);

			expect(created.spec.domains[0]?.host).toBe(name);
			expect(created.dnsNotes).toEqual([
				expect.objectContaining({
					host: name,
					outcome: "failed",
					message: expect.stringMatching(/rejected the token/),
				}),
			]);
			expect(JSON.stringify(created.dnsNotes)).not.toContain(TOKEN_A);
			expect((await owner.caller.service.get({ id: created.id })).id).toBe(created.id);
		});

		it("does not create anything for a service with no domain, an IP or an internal name", async () => {
			cf.zone("example.test", [TOKEN_A]);
			await provider("main", TOKEN_A);

			const created = await mk(["10.1.2.3", "intranet.local"]);

			expect(created.dnsNotes).toEqual([]);
			expect(cf.calls).toHaveLength(0);
		});
	});

	describe("a server that shares Berth's own proxy", () => {
		let single: Harness;
		let user: Actor;
		let localId: string;
		let remoteId: string;
		let env: string;

		beforeAll(async () => {
			single = await createHarness({
				WCWS_SINGLE_SERVER: "1",
				WCWS_BASE_URL: "http://berth.example.com:4100",
			});
			const org = await single.createOrg("Single");
			user = await single.addUser(org, "owner");
			localId = await single.addNode(org, "local");
			remoteId = await single.addNode(org, "remote");
			await single.db.db.insert(enrollToken).values({
				id: "enr_local",
				organizationId: org,
				name: "vm",
				tokenHash: "h".repeat(64),
				runtime: "docker",
				expiresAt: new Date(Date.now() + 60_000),
				usedAt: new Date(),
				usedByNodeId: localId,
			});
			await single.db.db.insert(instanceSetting).values({
				organizationId: org,
				key: LOCAL_NODE_SETTING_KEY,
				value: { tokenId: "enr_local" },
			});
			const project = await user.caller.project.create({ name: "P" });
			env = (await user.caller.environment.create({ projectId: project.id, name: "E" })).id;
		});
		afterAll(async () => {
			await single.close();
		});

		const attempt = async (onNode: string, domains: Record<string, unknown>[]) => {
			try {
				await user.caller.service.create({
					environmentId: env,
					name: `s-${++counter}`,
					spec: sampleSpec(onNode, { domains }),
				});
				return "";
			} catch (e) {
				return e instanceof Error ? e.message : String(e);
			}
		};
		const withProvider = {
			host: "a.example.com",
			port: 80,
			path: "/",
			https: true,
			dnsProviderId: "dns_x",
		};
		const wild = {
			host: "*.example.com",
			port: 80,
			path: "/",
			https: true,
			wildcard: true,
			dnsProviderId: "dns_x",
		};

		it("refuses a DNS provider and a wildcard on the local server, with what to do instead", async () => {
			const spec = sampleSpec(localId, {
				domains: [withProvider, { ...wild, host: "*.b.example.com" }],
			});
			const { violations } = await user.caller.service.preflight({ environmentId: env, spec });
			expect(
				violations
					.filter((v) => v.code === "DNS_CHALLENGE_UNSUPPORTED_HERE")
					.map((v) => [v.path, v.severity]),
			).toEqual([
				["domains.0.dnsProviderId", "error"],
				["domains.1.dnsProviderId", "error"],
				["domains.1.wildcard", "error"],
			]);
			const message = await attempt(localId, [withProvider]);
			expect(message).toMatch(/shares Berth's own proxy/);
			expect(message).toMatch(/Cloudflare proxy/);
			expect(message).toMatch(/Leave the DNS provider on None/);
		});

		it("lets a wildcard through when an uploaded certificate serves it", async () => {
			const message = await attempt(localId, [
				{
					host: "*.c.example.com",
					port: 80,
					path: "/",
					https: true,
					wildcard: true,
					certificateId: "crt_x",
				},
			]);
			expect(message).not.toContain("shares Berth's own proxy");
		});

		it("does not refuse the same domains on a remote node, which runs its own proxy", async () => {
			const message = await attempt(remoteId, [{ ...withProvider, host: "d.example.com" }]);
			expect(message).not.toContain("shares Berth's own proxy");
		});

		it("leaves a plain domain on the local server alone", async () => {
			expect(
				await attempt(localId, [{ host: "plain.example.com", port: 80, path: "/", https: false }]),
			).toBe("");
		});

		it("does not refuse anything in an install that is not single-server", async () => {
			// The main harness has no local node and no single-server flag: the same domain is only judged by the usual rules.
			const message = await owner.caller.service
				.create({
					environmentId: envId,
					name: `ns-${++counter}`,
					spec: sampleSpec(nodeId, { domains: [{ ...withProvider, host: "e.example.com" }] }),
				})
				.then(
					() => "",
					(e: unknown) => (e instanceof Error ? e.message : String(e)),
				);
			expect(message).not.toContain("shares Berth's own proxy");
		});
	});
});

describe("automatic DNS on deployment", () => {
	let w: World;
	let cf: FakeCloudflare;
	let counter = 0;

	beforeAll(async () => {
		w = await createWorld(["deploy"]);
		installHub(w.hub);
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
		await w.h.db.db
			.update(node)
			.set({ info: { connectedFrom: SERVER } })
			.where(eq(node.id, w.nodeId));
		cf = new FakeCloudflare();
		setOutboundFetch(cf.fetch);
		await w.owner.caller.dnsProvider.create({
			name: "main",
			kind: "cloudflare",
			credentials: { apiToken: TOKEN_A },
		});
	});
	afterAll(async () => {
		setOutboundFetch(null);
		installHub(null);
		await closeWorld(w);
	});
	beforeEach(() => {
		cf.reset();
		w.h.deps.limiter = new RateLimiter();
	});

	const deploy = async (name: string) => {
		const svc = await createService(w, `dep-${++counter}`, {
			domains: [{ host: name, port: 80, path: "/", https: false }],
		});
		cf.reset();
		cf.zone("example.test", [TOKEN_A]);
		return svc;
	};

	it("writes nothing on a deployment while the setting is left at its default, which is off", async () => {
		expect((await w.owner.caller.settings.get()).autoDnsRecords).toBe(false);
		const name = `deploy${++counter}.example.test`;
		const svc = await deploy(name);

		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);

		expect(done.status).toBe("succeeded");
		expect(cf.writes()).toHaveLength(0);
	});

	it("creates a missing record before the rollout, writes the log line and audits it", async () => {
		await w.owner.caller.settings.update({ autoDnsRecords: true });
		const name = `deploy${++counter}.example.test`;
		const svc = await deploy(name);

		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);

		expect(done.status).toBe("succeeded");
		expect(cf.writes()).toHaveLength(1);
		expect(
			(await logLines(w, deploymentId)).some((l) =>
				l.includes(`DNS: Created the A record for ${name}`),
			),
		).toBe(true);
		await until(
			async () =>
				(
					await w.h.db.db
						.select()
						.from(auditLog)
						.where(and(eq(auditLog.action, "service.fix_dns"), eq(auditLog.resourceId, svc.id)))
				).length === 1,
		);
	});

	it("goes on deploying when the provider fails, and says so in the log", async () => {
		await w.owner.caller.settings.update({ autoDnsRecords: true });
		const name = `deploy${++counter}.example.test`;
		const svc = await deploy(name);
		cf.mode = "forbidden";

		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);

		expect(done.status).toBe("succeeded");
		const lines = await logLines(w, deploymentId);
		expect(
			lines.some(
				(l) =>
					l.includes(`DNS record for ${name} was not set`) && l.includes("The deployment goes on."),
			),
		).toBe(true);
		expect(lines.join("\n")).not.toContain(TOKEN_A);
	});

	it("does not change a record that points elsewhere", async () => {
		const name = `deploy${++counter}.example.test`;
		const svc = await deploy(name);
		cf.records.set("example.test", [
			{ id: "rec-x", type: "A", name, content: OTHER, proxied: true },
		]);

		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		await waitForDeployment(w, deploymentId);

		expect(cf.writes()).toEqual([]);
	});
});
