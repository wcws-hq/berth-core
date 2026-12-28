import { createHash } from "node:crypto";
import { isAppError } from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	fetchRegistryDigest,
	type RegistryRequest,
	type RegistryResponse,
	type RegistryTransport,
} from "../src/image-check";
import { Harness } from "./helpers/harness";

const sha = (seed: string): string => `sha256:${createHash("sha256").update(seed).digest("hex")}`;
const NEW = sha("new");
const OLD = sha("old");

type Seen = { url: string; method: string; headers: Record<string, string> };

/** A registry that answers from a function and remembers every request it got. */
function fakeRegistry(
	answer: (req: RegistryRequest) => {
		status: number;
		headers?: Partial<Record<string, string>>;
		body?: string;
	},
): { transport: RegistryTransport; seen: Seen[] } {
	const seen: Seen[] = [];
	const transport: RegistryTransport = async (req) => {
		seen.push({ url: req.url.toString(), method: req.method, headers: req.headers });
		const res = answer(req);
		const headers = Object.fromEntries(
			Object.entries(res.headers ?? {}).filter((e): e is [string, string] => e[1] !== undefined),
		);
		return {
			status: res.status,
			headers,
			body: Buffer.from(res.body ?? ""),
		} satisfies RegistryResponse;
	};
	return { transport, seen };
}

const signal = new AbortController().signal;

async function failureOf(run: Promise<unknown>): Promise<{ code: string; message: string }> {
	try {
		await run;
	} catch (e) {
		if (isAppError(e)) return { code: e.code, message: e.message };
		throw e;
	}
	throw new Error("expected the check to fail");
}

describe("fetchRegistryDigest", () => {
	it("asks Docker Hub through the anonymous token handshake and returns the digest of the tag", async () => {
		const reg = fakeRegistry((req) => {
			if (req.url.host === "auth.docker.io") return { status: 200, body: '{"token":"tok-1"}' };
			if (req.headers.authorization === "Bearer tok-1") {
				return { status: 200, headers: { "docker-content-digest": NEW } };
			}
			return {
				status: 401,
				headers: {
					"www-authenticate":
						'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"',
				},
			};
		});

		const digest = await fetchRegistryDigest("postgres:17.12", {
			transport: reg.transport,
			signal,
		});

		expect(digest).toBe(NEW);
		const [first, token, second] = reg.seen;
		expect(first?.url).toBe("https://registry-1.docker.io/v2/library/postgres/manifests/17.12");
		expect(first?.method).toBe("HEAD");
		// The registry must be told to answer with the manifest list digest a multi-platform tag points at.
		expect(first?.headers.accept).toContain("application/vnd.oci.image.index.v1+json");
		const tokenUrl = new URL(token?.url ?? "");
		expect(tokenUrl.searchParams.get("service")).toBe("registry.docker.io");
		expect(tokenUrl.searchParams.get("scope")).toBe("repository:library/postgres:pull");
		expect(token?.headers.authorization).toBeUndefined();
		expect(second?.headers.authorization).toBe("Bearer tok-1");
	});

	it("signs in to the token service with the saved credentials when the realm is the registry's own domain", async () => {
		const reg = fakeRegistry((req) => {
			if (req.url.pathname === "/token") return { status: 200, body: '{"access_token":"tok-2"}' };
			if (req.headers.authorization === "Bearer tok-2") {
				return { status: 200, headers: { "docker-content-digest": NEW } };
			}
			return {
				status: 401,
				headers: {
					"www-authenticate":
						'Bearer realm="https://auth.registry.example.com/token",service="registry.example.com",scope="repository:team/app:pull"',
				},
			};
		});

		const digest = await fetchRegistryDigest("registry.example.com/team/app:2.1.0", {
			auth: { server: "registry.example.com", username: "bot", password: "s3cret" },
			transport: reg.transport,
			signal,
		});

		expect(digest).toBe(NEW);
		const token = reg.seen.find((s) => s.url.includes("/token"));
		expect(token?.headers.authorization).toBe(
			`Basic ${Buffer.from("bot:s3cret").toString("base64")}`,
		);
		// The scope the registry asked for is used as it came.
		expect(new URL(token?.url ?? "").searchParams.get("scope")).toBe("repository:team/app:pull");
	});

	it("never sends the saved credentials to a token service on an unrelated host", async () => {
		const reg = fakeRegistry((req) => {
			if (req.url.host === "tokens.evil.test") return { status: 401 };
			return {
				status: 401,
				headers: { "www-authenticate": 'Bearer realm="https://tokens.evil.test/token"' },
			};
		});

		const failure = await failureOf(
			fetchRegistryDigest("registry.example.com/team/app:2.1.0", {
				auth: { server: "registry.example.com", username: "bot", password: "s3cret" },
				transport: reg.transport,
				signal,
			}),
		);

		expect(failure.code).toBe("RUNTIME_ERROR");
		const toEvil = reg.seen.filter((s) => s.url.includes("tokens.evil.test"));
		expect(toEvil).toHaveLength(1);
		expect(toEvil[0]?.headers.authorization).toBeUndefined();
		expect(JSON.stringify(failure)).not.toContain("s3cret");
	});

	it("answers a Basic challenge with the saved credentials", async () => {
		const expected = `Basic ${Buffer.from("bot:s3cret").toString("base64")}`;
		const reg = fakeRegistry((req) =>
			req.headers.authorization === expected
				? { status: 200, headers: { "docker-content-digest": NEW } }
				: { status: 401, headers: { "www-authenticate": 'Basic realm="registry"' } },
		);

		const digest = await fetchRegistryDigest("harbor.internal.example/team/app:1.0.0", {
			auth: { server: "harbor.internal.example", username: "bot", password: "s3cret" },
			transport: reg.transport,
			signal,
		});

		expect(digest).toBe(NEW);
	});

	it("follows a redirect and does not forward the credentials to the other host", async () => {
		const reg = fakeRegistry((req) => {
			if (req.url.pathname === "/token") return { status: 200, body: '{"token":"tok-3"}' };
			if (req.url.host === "ghcr.io" && !req.headers.authorization) {
				return {
					status: 401,
					headers: { "www-authenticate": 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' },
				};
			}
			if (req.url.host === "ghcr.io") {
				return { status: 307, headers: { location: "https://cdn.example.net/manifests/abc" } };
			}
			return { status: 200, headers: { "docker-content-digest": NEW } };
		});

		const digest = await fetchRegistryDigest("ghcr.io/acme/web:latest", {
			transport: reg.transport,
			signal,
		});

		expect(digest).toBe(NEW);
		const last = reg.seen.at(-1);
		expect(last?.url).toBe("https://cdn.example.net/manifests/abc");
		expect(last?.headers.authorization).toBeUndefined();
		const redirected = reg.seen.find(
			(s) => s.url.startsWith("https://ghcr.io/v2/") && s.headers.authorization,
		);
		expect(redirected?.headers.authorization).toBe("Bearer tok-3");
	});

	it("keeps the token on a redirect within the same host", async () => {
		const reg = fakeRegistry((req) => {
			if (req.url.pathname === "/token") return { status: 200, body: '{"token":"tok-4"}' };
			if (!req.headers.authorization) {
				return {
					status: 401,
					headers: { "www-authenticate": 'Bearer realm="https://registry.example.com/token"' },
				};
			}
			if (req.url.pathname.endsWith("/moved")) {
				return { status: 200, headers: { "docker-content-digest": NEW } };
			}
			return { status: 302, headers: { location: "/v2/acme/web/manifests/moved" } };
		});

		await fetchRegistryDigest("registry.example.com/acme/web:1", {
			transport: reg.transport,
			signal,
		});

		const last = reg.seen.at(-1);
		expect(last?.url).toBe("https://registry.example.com/v2/acme/web/manifests/moved");
		expect(last?.headers.authorization).toBe("Bearer tok-4");
	});

	it("refuses a redirect to plain http and a redirect loop", async () => {
		const toHttp = fakeRegistry(() => ({
			status: 302,
			headers: { location: "http://registry.example.com/v2/acme/web/manifests/1" },
		}));
		expect(
			(
				await failureOf(
					fetchRegistryDigest("registry.example.com/acme/web:1", {
						transport: toHttp.transport,
						signal,
					}),
				)
			).code,
		).toBe("POLICY_VIOLATION");

		const loop = fakeRegistry(() => ({
			status: 302,
			headers: { location: "/v2/acme/web/manifests/1" },
		}));
		const failure = await failureOf(
			fetchRegistryDigest("registry.example.com/acme/web:1", { transport: loop.transport, signal }),
		);
		expect(failure.message).toMatch(/too many times/);
		expect(loop.seen).toHaveLength(4);
	});

	it("hashes the manifest itself when the registry does not send a digest header", async () => {
		const manifest = '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json"}';
		const reg = fakeRegistry((req) =>
			req.method === "HEAD" ? { status: 200 } : { status: 200, body: manifest },
		);

		const digest = await fetchRegistryDigest("registry.example.com/acme/web:1", {
			transport: reg.transport,
			signal,
		});

		expect(digest).toBe(`sha256:${createHash("sha256").update(manifest).digest("hex")}`);
		expect(reg.seen.map((s) => s.method)).toEqual(["HEAD", "GET"]);
	});

	it("does not trust a digest header that is not a sha256 digest", async () => {
		const reg = fakeRegistry(() => ({
			status: 200,
			headers: { "docker-content-digest": "md5:abc" },
		}));
		const failure = await failureOf(
			fetchRegistryDigest("registry.example.com/acme/web:1", { transport: reg.transport, signal }),
		);
		expect(failure.message).toMatch(/digest/);
	});

	it("says what went wrong in plain words for a missing tag, a rate limit and a refusal", async () => {
		const run = (status: number, auth?: { server: string; username: string; password: string }) =>
			failureOf(
				fetchRegistryDigest("registry.example.com/acme/web:1", {
					...(auth ? { auth } : {}),
					transport: fakeRegistry(() => ({ status })).transport,
					signal,
				}),
			);

		expect(await run(404)).toMatchObject({ code: "NOT_FOUND" });
		expect(await run(429)).toMatchObject({ code: "RATE_LIMITED" });
		expect((await run(403)).message).toMatch(/Add the registry under Registries/);
		expect(
			(await run(403, { server: "registry.example.com", username: "u", password: "p" })).message,
		).toMatch(/did not accept the saved credentials/);
	});

	it("refuses an image that is pinned to a digest and a reference that is not well formed", async () => {
		const reg = fakeRegistry(() => ({ status: 200 }));
		const pinned = await failureOf(
			fetchRegistryDigest(`postgres:17.12@${OLD}`, { transport: reg.transport, signal }),
		);
		expect(pinned.code).toBe("BAD_REQUEST");
		const bad = await failureOf(
			fetchRegistryDigest("registry.example.com/../etc:1", { transport: reg.transport, signal }),
		);
		expect(bad.code).toBe("BAD_REQUEST");
		expect(reg.seen).toHaveLength(0);
	});
});

describe("image.check on the dispatcher", () => {
	let h: Harness;
	let seen: Seen[];

	beforeEach(async () => {
		const reg = fakeRegistry((req) =>
			req.url.pathname.includes("/mysql/")
				? { status: 200, headers: { "docker-content-digest": NEW } }
				: { status: 404 },
		);
		seen = reg.seen;
		h = await Harness.create({ registryTransport: reg.transport });
	});
	afterEach(async () => {
		await h.dispose();
	});

	it("answers with the digests the node has, the digest the registry serves and the source label", async () => {
		h.runtime.inspectImageImpl = async () => ({
			id: "sha256:img",
			digests: [OLD],
			sourceLabel: "https://github.com/mysql/mysql-server",
		});
		const ref = {
			workloadId: "svc_1",
			orgSlug: "acme",
			projectSlug: "shop",
			environmentSlug: "prod",
			name: "db",
		};

		const result = await h.run({ kind: "image.check", image: "mysql:8.4", ref });

		expect(result).toMatchObject({
			ok: true,
			data: {
				localDigests: [OLD],
				remoteDigest: NEW,
				sourceLabel: "https://github.com/mysql/mysql-server",
			},
		});
		expect(h.runtime.calls.find((c) => c.method === "inspectImage")?.args).toEqual([
			"mysql:8.4",
			ref,
		]);
		expect(seen.map((s) => s.method)).toEqual(["HEAD"]);
	});

	it("never pulls the image", async () => {
		await h.run({ kind: "image.check", image: "mysql:8.4" });
		expect(h.runtime.calls.map((c) => c.method)).toEqual(["inspectImage"]);
	});

	it("drops a source label that is too long for the answer instead of failing the check", async () => {
		h.runtime.inspectImageImpl = async () => ({
			id: "sha256:img",
			digests: [OLD],
			sourceLabel: `https://github.com/${"a".repeat(600)}`,
		});
		const result = await h.run({ kind: "image.check", image: "mysql:8.4" });
		expect(result).toMatchObject({ ok: true, data: { sourceLabel: null } });
	});

	it("refuses credentials that belong to another registry before anything is sent", async () => {
		const result = await h.run({
			kind: "image.check",
			image: "ghcr.io/acme/web:latest",
			pullAuth: { server: "registry.example.com", username: "u", password: "p" },
		});
		expect(result).toMatchObject({ ok: false, error: { code: "POLICY_VIOLATION" } });
		expect(seen).toHaveLength(0);
	});

	it("reports a tag the registry does not have", async () => {
		const result = await h.run({ kind: "image.check", image: "ghcr.io/acme/web:latest" });
		expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
	});
});
