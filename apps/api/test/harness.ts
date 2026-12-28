import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { customRole, member, node, organization } from "@wcws/db";
import { createTestDb, type TestDb } from "@wcws/db/testing";
import { newId } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { createPasswordUser } from "../src/auth";
import { createRuntime, type Runtime } from "../src/bootstrap";
import { loadConfig } from "../src/config";
import { type Context, createContext } from "../src/context";
import type { Deps } from "../src/deps";
import { appRouter } from "../src/router";
import { createCallerFactory, type ProcedureMeta } from "../src/trpc";

const createCaller = createCallerFactory(appRouter);
type Caller = ReturnType<typeof createCaller>;

export const PASSWORD = "correct horse battery staple";
export const BASE_URL = "http://localhost:4100";

export type Actor = {
	userId: string;
	email: string;
	orgId: string;
	cookie: string;
	caller: Caller;
};

export type Harness = {
	db: TestDb;
	deps: Deps;
	dataDir: string;
	webDist: string;
	app: ReturnType<typeof createApp>;
	/** Caller with no credentials. */
	anon: Caller;
	callerWith(headers: Record<string, string>): Caller;
	contextFor(headers: Record<string, string>): Promise<Context>;
	createOrg(name: string): Promise<string>;
	addUser(orgId: string, role: string, label?: string): Promise<Actor>;
	addNode(orgId: string, name?: string): Promise<string>;
	addCustomRole(orgId: string, permissions: string[], name?: string): Promise<string>;
	signIn(email: string, password?: string): Promise<string>;
	close(): Promise<void>;
};

export async function createHarness(env: Record<string, string> = {}): Promise<Harness> {
	const db = await createTestDb();
	const dataDir = mkdtempSync(join(tmpdir(), "wcws-api-test-"));
	const webDist = join(dataDir, "web");
	mkdirSync(webDist);
	const config = loadConfig({
		WCWS_DATA_DIR: dataDir,
		DATABASE_URL: db.url,
		WCWS_BASE_URL: BASE_URL,
		WCWS_WEB_DIST: webDist,
		...env,
	});
	const runtime: Runtime = await createRuntime(config);
	const { deps } = runtime;
	const app = createApp(deps);

	const contextFor = (headers: Record<string, string>) =>
		createContext(deps, {
			requestId: "test-request-0001",
			ip: "203.0.113.7",
			headers: new Headers(headers),
			resHeaders: new Headers(),
		});
	const callerWith = (headers: Record<string, string>): Caller =>
		createCaller(() => contextFor(headers));

	const signIn = async (email: string, password = PASSWORD): Promise<string> => {
		const res = await deps.auth.api.signInEmail({ body: { email, password }, asResponse: true });
		if (!res.ok) throw new Error(`sign-in failed for ${email}: ${res.status}`);
		return res.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.join("; ");
	};

	let counter = 0;
	return {
		db,
		deps,
		dataDir,
		webDist,
		app,
		anon: callerWith({}),
		callerWith,
		contextFor,
		signIn,
		async createOrg(name) {
			const id = newId("org");
			// Like production, the first organization on an instance is the operator; later ones are tenants.
			const operatorExists =
				(
					await db.db
						.select({ id: organization.id })
						.from(organization)
						.where(eq(organization.isOperator, true))
						.limit(1)
				).length > 0;
			await db.db.insert(organization).values({
				id,
				name,
				slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${id.slice(-4)}`,
				isOperator: !operatorExists,
			});
			return id;
		},
		async addUser(orgId, role, label = role) {
			const email = `${label}-${++counter}-${orgId.slice(-4)}@example.com`;
			const user = await createPasswordUser(deps.auth, { name: label, email, password: PASSWORD });
			await db.db
				.insert(member)
				.values({ id: newId("mem"), organizationId: orgId, userId: user.id, role });
			const cookie = await signIn(email);
			return { userId: user.id, email, orgId, cookie, caller: callerWith({ cookie }) };
		},
		async addNode(orgId, name = "node-1") {
			const id = newId("nod");
			await db.db
				.insert(node)
				.values({ id, organizationId: orgId, name: `${name}-${id.slice(-4)}`, status: "online" });
			return id;
		},
		async addCustomRole(orgId, permissions, name = "custom") {
			const id = newId("rol");
			await db.db
				.insert(customRole)
				.values({ id, organizationId: orgId, name: `${name}-${id.slice(-4)}`, permissions });
			return id;
		},
		async close() {
			await runtime.close();
			await db.drop();
			rmSync(dataDir, { recursive: true, force: true });
		},
	};
}

/** Walk `a.b.c` on a caller or router record. */
export function byPath<T>(root: unknown, path: string): T {
	let cur: unknown = root;
	for (const part of path.split(".")) cur = (cur as Record<string, unknown>)[part];
	return cur as T;
}

/** Capture the TRPC error code of a rejected call, or "OK" if it resolved. */
export async function codeOf(fn: () => Promise<unknown>): Promise<string> {
	try {
		const result = await fn();
		// Subscriptions resolve to an async iterable; close it so nothing keeps polling.
		const iterator = (result as { [Symbol.asyncIterator]?: () => AsyncIterator<unknown> } | null)?.[
			Symbol.asyncIterator
		]?.();
		await iterator?.return?.();
		return "OK";
	} catch (e) {
		return (e as { code?: string }).code ?? `THROWN:${String(e)}`;
	}
}

export const sampleSpec = (nodeId: string, over: Record<string, unknown> = {}) => ({
	source: { type: "image" as const, image: "nginx:1.27.2" },
	nodeId,
	replicas: 1,
	ports: [{ container: 80, protocol: "tcp" as const }],
	...over,
});

export type ProcedureInfo = { path: string; meta: ProcedureMeta | undefined; type: string };

/** Flat list of every procedure on the app router with its declared access meta. */
export function listProcedures(): ProcedureInfo[] {
	const flat = appRouter._def.procedures as unknown as Record<
		string,
		{ _def: { meta?: ProcedureMeta; type: string } }
	>;
	return Object.entries(flat).map(([path, p]) => ({ path, meta: p._def.meta, type: p._def.type }));
}

export async function readJson<T>(res: Response): Promise<T> {
	return (await res.json()) as T;
}
