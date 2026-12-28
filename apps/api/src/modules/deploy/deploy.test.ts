import {
	auditLog,
	deployment,
	deploymentLog,
	environment,
	gitProvider,
	node,
	registry,
	secret,
	service,
	serviceRevision,
} from "@wcws/db";
import { AppError, isLocalImage, LOCAL_IMAGE_PREFIX, newId, type Op } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { codeOf, sampleSpec } from "../../../test/harness";
import { fakeProviderApi } from "../../../test/integrations";
import { setOutboundFetch } from "../../safe-fetch";
import { resolveDatabaseLinks } from "../database/service";
import { setDeployEngine as setTemplateDeployEngine } from "../template/engine-port";
import { startDeployEngine, stopDeployEngine } from "./engine";
import { subscribeDeploymentEvents } from "./events";
import {
	builtImage,
	closeWorld,
	createService,
	createWorld,
	gitSource,
	logLines,
	runningStatus,
	until,
	type World,
	waitForDeployment,
} from "./testing";

type ApplyOp = Extract<Op, { kind: "workload.apply" }>;

const DIGEST = `sha256:${"a".repeat(64)}`;
let lastBuilt = "";

describe("deploy engine", () => {
	let w: World;
	let counter = 0;
	const name = (base: string) => `${base}-${++counter}`;

	const applies = (): ApplyOp[] =>
		w.hub.callsOf("workload.apply").flatMap((c) => (c.op.kind === "workload.apply" ? [c.op] : []));

	beforeAll(async () => {
		w = await createWorld();
	});
	afterAll(async () => {
		await closeWorld(w);
	});
	beforeEach(async () => {
		w.hub.calls.length = 0;
		w.hub.setOnline(w.nodeId);
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
		w.hub.handle("build.run", (_n, op, ctx) => {
			if (op.kind !== "build.run") return {};
			const line = (ts: number, text: string) =>
				ctx.emit({ type: "event", event: "build.log", buildId: op.buildId, ts, line: text });
			line(1, "Building");
			if (!op.localOnly) line(2, "Pushing image");
			const built = builtImage(op, DIGEST);
			lastBuilt = built.imageRef;
			line(3, op.localOnly ? "Built on this node (not pushed)" : "Pushed");
			return built;
		});
		await w.owner.caller.settings.update({
			allowedRegistries: [],
			scanImages: false,
			blockCriticalVulnerabilities: true,
		});
	});

	/** Runs `fn` while a second node is the only one that can build, so a build is never local. */
	const withRemoteBuilder = async (fn: (builderId: string) => Promise<void>): Promise<void> => {
		const other = await w.h.addNode(w.orgId, name("builder"));
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["build"] })
			.where(eq(node.id, other));
		w.hub.setOnline(other);
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, w.nodeId));
		try {
			await fn(other);
		} finally {
			await w.h.db.db
				.update(node)
				.set({ capabilities: ["deploy", "build", "scan"] })
				.where(eq(node.id, w.nodeId));
			w.hub.setOnline(other, false);
		}
	};

	it("runs an image service to succeeded with ordered log lines and a pinned revision image", async () => {
		const svc = await createService(w, name("happy"));
		const events: string[] = [];
		const stop = new AbortController();
		const watching = (async () => {
			for await (const e of subscribeDeploymentEvents((x) => x.serviceId === svc.id, stop.signal)) {
				events.push(e.status);
			}
		})();

		const queued = await w.owner.caller.service.deploy({ id: svc.id });
		expect(queued).toMatchObject({ status: "queued", revision: 1, deduped: false });
		const done = await waitForDeployment(w, queued.deploymentId);
		stop.abort();
		await watching;

		expect(done.status).toBe("succeeded");
		expect(done.image).toBe("nginx:1.27.2");
		expect(done.nodeId).toBe(w.nodeId);
		expect(events).toEqual(["queued", "deploying", "healthcheck", "succeeded"]);

		const lines = await logLines(w, done.id);
		const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
		expect(at("Queued revision 1")).toBe(0);
		expect(at("started for")).toBeGreaterThan(at("Queued"));
		expect(at("Stage: deploying")).toBeGreaterThan(at("started for"));
		expect(at("Applying nginx:1.27.2")).toBeGreaterThan(at("Stage: deploying"));
		expect(at("Deployment succeeded")).toBe(lines.length - 1);

		const apply = applies().at(-1);
		expect(apply?.workload).toMatchObject({
			workloadId: svc.id,
			revisionId: done.revisionId,
			name: svc.name,
			image: "nginx:1.27.2",
			podSecurityEnforce: "restricted",
		});
		const rev = (
			await w.h.db.db.select().from(serviceRevision).where(eq(serviceRevision.id, done.revisionId))
		)[0];
		expect(rev?.image).toBe("nginx:1.27.2");
		const audit = await w.h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "service.deploy"), eq(auditLog.resourceId, svc.id)));
		expect(audit).toHaveLength(1);
		expect(audit[0]?.actorType).toBe("user");
	});

	it("builds git sources on the node that runs them and deploys the local image without pushing", async () => {
		const svc = await createService(w, name("shop"), { source: gitSource() });
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("succeeded");
		expect(done.image).toBe(lastBuilt);

		const build = w.hub.callsOf("build.run")[0]?.op;
		expect(build).toMatchObject({
			kind: "build.run",
			repoUrl: "https://git.example.com/acme/shop.git",
			ref: "main",
		});
		expect(build).toMatchObject({ kind: "build.run", localOnly: true });
		expect(build?.kind === "build.run" && build.imageRef.startsWith(LOCAL_IMAGE_PREFIX)).toBe(true);
		expect(build).not.toHaveProperty("pushAuth");
		expect(done.image).toBe(build?.kind === "build.run" ? build.imageRef : "");
		expect(applies().at(-1)?.workload.image).toBe(lastBuilt);
		expect(applies().at(-1)?.workload).not.toHaveProperty("pullAuth");

		const lines = await logLines(w, deploymentId);
		expect(lines).toEqual(expect.arrayContaining(["Building", "Built on this node (not pushed)"]));
		expect(lines).not.toContain("Pushing image");
		const rev = (
			await w.h.db.db.select().from(serviceRevision).where(eq(serviceRevision.id, done.revisionId))
		)[0];
		expect(rev?.image).toBe(lastBuilt);
	});

	it("records the building and deploying stages for a local build, with no pushing stage", async () => {
		const svc = await createService(w, name("stages"), { source: gitSource() });
		const seen: string[] = [];
		const stop = new AbortController();
		const watching = (async () => {
			for await (const e of subscribeDeploymentEvents((x) => x.serviceId === svc.id, stop.signal)) {
				if (seen.at(-1) !== e.status) seen.push(e.status);
			}
		})();
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		await waitForDeployment(w, deploymentId);
		stop.abort();
		await watching;
		expect(seen).toEqual(["queued", "building", "deploying", "healthcheck", "succeeded"]);
	});

	it("pushes to the build registry and deploys the digest when another node builds", async () => {
		await withRemoteBuilder(async (builder) => {
			const svc = await createService(w, name("remote"), { source: gitSource() });
			const seen: string[] = [];
			const stop = new AbortController();
			const watching = (async () => {
				for await (const e of subscribeDeploymentEvents(
					(x) => x.serviceId === svc.id,
					stop.signal,
				)) {
					if (seen.at(-1) !== e.status) seen.push(e.status);
				}
			})();
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, deploymentId);
			stop.abort();
			await watching;
			expect(done.status).toBe("succeeded");
			const call = w.hub.callsOf("build.run")[0];
			expect(call?.nodeId).toBe(builder);
			expect(call?.op).toMatchObject({ imageRef: expect.stringMatching(/^localhost:5001\//) });
			expect(call?.op).not.toHaveProperty("localOnly");
			expect(done.image).toBe(lastBuilt);
			expect(done.image).toContain(`@${DIGEST}`);
			expect(seen).toEqual([
				"queued",
				"building",
				"pushing",
				"deploying",
				"healthcheck",
				"succeeded",
			]);
		});
	});

	it("pushes to the build registry when the node that runs the service is Kubernetes", async () => {
		const kube = await w.h.addNode(w.orgId, name("kube"));
		await w.h.db.db
			.update(node)
			.set({ runtime: "kubernetes", capabilities: ["deploy", "build"] })
			.where(eq(node.id, kube));
		w.hub.setOnline(kube);
		try {
			const svc = await createService(w, name("kube-shop"), { source: gitSource() }, kube);
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("succeeded");
			const call = w.hub.callsOf("build.run")[0];
			expect(call?.nodeId).toBe(kube);
			expect(call?.op).toMatchObject({ imageRef: expect.stringMatching(/^localhost:5001\//) });
			expect(call?.op).not.toHaveProperty("localOnly");
			expect(done.image).toContain(`@${DIGEST}`);
		} finally {
			w.hub.setOnline(kube, false);
		}
	});

	it("falls back to another online build node when the service node cannot build", async () => {
		const other = await w.h.addNode(w.orgId, "builder");
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["build"] })
			.where(eq(node.id, other));
		w.hub.setOnline(other);
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, w.nodeId));
		try {
			const svc = await createService(w, name("fallback"), { source: gitSource() });
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			expect((await waitForDeployment(w, deploymentId)).status).toBe("succeeded");
			expect(w.hub.callsOf("build.run")[0]?.nodeId).toBe(other);
			expect(w.hub.callsOf("workload.apply")[0]?.nodeId).toBe(w.nodeId);
		} finally {
			await w.h.db.db
				.update(node)
				.set({ capabilities: ["deploy", "build", "scan"] })
				.where(eq(node.id, w.nodeId));
			w.hub.setOnline(other, false);
		}
	});

	it("fails with a clear message when no node can build", async () => {
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, w.nodeId));
		try {
			const svc = await createService(w, name("nobuild"), { source: gitSource() });
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("failed");
			expect(done.error).toContain("build capability");
			expect(w.hub.callsOf("workload.apply")).toHaveLength(0);
		} finally {
			await w.h.db.db
				.update(node)
				.set({ capabilities: ["deploy", "build", "scan"] })
				.where(eq(node.id, w.nodeId));
		}
	});

	it("resolves secrets into the op and never writes their value to logs, rows or errors", async () => {
		const value = "postgres://app:hunter2-correct-horse@db.internal/shop";
		await w.owner.caller.secret.create({ environmentId: w.envId, name: "DATABASE_URL", value });
		const svc = await createService(w, name("secrets"), {
			secretEnv: [{ name: "DATABASE_URL", secretName: "DATABASE_URL" }],
		});
		// A node that echoes its inputs into its progress messages must still not leak them.
		w.hub.handle("workload.apply", (_n, op, ctx) => {
			if (op.kind !== "workload.apply") return {};
			ctx.emit({
				type: "event",
				event: "workload.status",
				status: {
					workloadId: op.workload.workloadId,
					phase: "starting",
					readyReplicas: 0,
					desiredReplicas: 1,
					message: `connecting to ${value}`,
					updatedAt: new Date().toISOString(),
				},
			});
			return runningStatus(op);
		});
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("succeeded");

		expect(applies().at(-1)?.workload.secrets).toEqual({ DATABASE_URL: value });
		const lines = await logLines(w, deploymentId);
		expect(lines.some((l) => l.includes("connecting to"))).toBe(true);
		const everything = JSON.stringify([
			lines,
			await w.h.db.db.select().from(deployment).where(eq(deployment.id, deploymentId)),
			await w.h.db.db.select().from(deploymentLog),
			await w.h.db.db.select().from(serviceRevision).where(eq(serviceRevision.serviceId, svc.id)),
			await w.h.db.db.select().from(service).where(eq(service.id, svc.id)),
			await w.h.db.db.select().from(auditLog),
		]);
		expect(everything).not.toContain("hunter2");
	});

	it("fails before any node call when a secret has disappeared", async () => {
		await w.owner.caller.secret.create({
			environmentId: w.envId,
			name: "TEMP_TOKEN",
			value: "tmp-value-1",
		});
		const svc = await createService(w, name("gone"), {
			secretEnv: [{ name: "TEMP_TOKEN", secretName: "TEMP_TOKEN" }],
		});
		await w.h.db.db.delete(secret).where(eq(secret.name, "TEMP_TOKEN"));
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("TEMP_TOKEN");
		expect(w.hub.calls).toHaveLength(0);
	});

	describe("database links", () => {
		const newDatabase = async (
			engineName: "postgres" | "mysql",
			base: string,
			environmentId = w.envId,
		) => {
			setTemplateDeployEngine(w.engine);
			const dbName = name(base);
			const created = await w.owner.caller.database.create({
				environmentId,
				nodeId: w.nodeId,
				engine: engineName,
				name: dbName,
			});
			const done = await waitForDeployment(w, created.deploymentId ?? "");
			expect(done.status).toBe("succeeded");
			const conn = await w.owner.caller.database.revealConnection({ id: created.id });
			return { id: created.id, name: dbName, conn };
		};
		const appliedFor = (serviceName: string): ApplyOp | undefined =>
			applies()
				.filter((a) => a.workload.name === serviceName)
				.at(-1);
		const linked = (service: string, env: string, part = "url") => ({ env, service, part });

		afterAll(() => {
			setTemplateDeployEngine(null);
		});

		it("injects the connection of a postgres and a mysql database into the node op", async () => {
			const pg = await newDatabase("postgres", "pgdb");
			const my = await newDatabase("mysql", "mydb");
			const svc = await createService(w, name("linked"), {
				databaseLinks: [
					linked(pg.name, "DATABASE_URL"),
					linked(my.name, "MYSQL_URL"),
					linked(pg.name, "PG_HOST", "host"),
					linked(pg.name, "PG_PORT", "port"),
					linked(pg.name, "PG_USER", "username"),
					linked(pg.name, "PG_PASSWORD", "password"),
					linked(pg.name, "PG_DATABASE", "database"),
				],
			});
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			expect((await waitForDeployment(w, deploymentId)).status).toBe("succeeded");

			const secrets = appliedFor(svc.name)?.workload.secrets;
			expect(secrets?.DATABASE_URL).toBe(pg.conn.connectionString);
			expect(secrets?.DATABASE_URL).toMatch(
				new RegExp(`^postgresql://app:[A-Za-z0-9]{32}@${pg.name}:5432/`),
			);
			expect(secrets?.MYSQL_URL).toBe(my.conn.connectionString);
			expect(secrets?.MYSQL_URL).toMatch(
				new RegExp(`^mysql://app:[A-Za-z0-9]{32}@${my.name}:3306/`),
			);
			expect(secrets).toMatchObject({
				PG_HOST: pg.name,
				PG_PORT: "5432",
				PG_USER: "app",
				PG_PASSWORD: pg.conn.password,
				PG_DATABASE: pg.conn.databaseName,
			});
			// The node never gets the link itself, and the stored spec keeps only names.
			expect(JSON.stringify(appliedFor(svc.name)?.workload.spec)).not.toContain("databaseLinks");
			const stored = await w.h.db.db.select().from(service).where(eq(service.id, svc.id));
			expect(JSON.stringify(stored)).not.toContain(pg.conn.password);
			expect(JSON.stringify(stored)).not.toContain(my.conn.password);
		});

		it("keeps the password out of the deployment log, rows, audit and errors", async () => {
			const pg = await newDatabase("postgres", "pgsafe");
			const svc = await createService(w, name("linkedsafe"), {
				databaseLinks: [
					linked(pg.name, "DATABASE_URL"),
					linked(pg.name, "DB_PASSWORD", "password"),
				],
			});
			w.hub.handle("workload.apply", (_n, op, ctx) => {
				if (op.kind !== "workload.apply") return {};
				ctx.emit({
					type: "event",
					event: "workload.status",
					status: {
						workloadId: op.workload.workloadId,
						phase: "starting",
						readyReplicas: 0,
						desiredReplicas: 1,
						message: `url ${op.workload.secrets.DATABASE_URL} pass ${op.workload.secrets.DB_PASSWORD}`,
						updatedAt: new Date().toISOString(),
					},
				});
				return runningStatus(op);
			});
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			expect((await waitForDeployment(w, deploymentId)).status).toBe("succeeded");

			const lines = await logLines(w, deploymentId);
			expect(lines.some((l) => l.includes("url "))).toBe(true);
			const everything = JSON.stringify([
				lines,
				await w.h.db.db.select().from(deployment).where(eq(deployment.id, deploymentId)),
				await w.h.db.db.select().from(deploymentLog),
				await w.h.db.db.select().from(serviceRevision).where(eq(serviceRevision.serviceId, svc.id)),
				await w.h.db.db.select().from(auditLog),
			]);
			expect(everything).not.toContain(pg.conn.password);
			expect(everything).not.toContain(pg.conn.connectionString);
		});

		it.each([
			[
				"is gone",
				"no service with this name exists in this environment.",
				async (db: { id: string; name: string }) => {
					await w.h.db.db.delete(service).where(eq(service.id, db.id));
				},
			],
			[
				"is not a managed database",
				"this service is not a managed database.",
				async (db: { id: string; name: string }) => {
					await w.h.db.db.update(service).set({ kind: "app" }).where(eq(service.id, db.id));
				},
			],
			[
				"has no password secret",
				"the database has no password secret.",
				async (db: { id: string; name: string }) => {
					const [row] = await w.h.db.db.select().from(service).where(eq(service.id, db.id));
					if (!row) throw new Error("database row missing");
					await w.h.db.db
						.update(service)
						.set({ spec: { ...row.spec, secretEnv: [] } })
						.where(eq(service.id, db.id));
				},
			],
			[
				"was never deployed",
				"the database has not been deployed yet. Deploy it first.",
				async (db: { id: string; name: string }) => {
					await w.h.db.db.delete(deployment).where(eq(deployment.serviceId, db.id));
				},
			],
			[
				"lost its password secret",
				"password secret",
				async (db: { id: string; name: string }) => {
					await w.h.db.db.delete(secret).where(eq(secret.name, `${db.name}-password`));
				},
			],
		])(
			"fails the deployment before any node call when the database %s",
			async (_case, message, breakIt) => {
				const pg = await newDatabase("postgres", "pgbreak");
				const svc = await createService(w, name("linkedfail"), {
					databaseLinks: [linked(pg.name, "DATABASE_URL")],
				});
				await breakIt(pg);
				w.hub.calls.length = 0;
				const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
				const done = await waitForDeployment(w, deploymentId);
				expect(done.status).toBe("failed");
				expect(done.error).toContain(`Database link to ${pg.name}:`);
				expect(done.error).toContain(message);
				expect(w.hub.calls).toHaveLength(0);
			},
		);

		it("cannot link a database of another environment or another organization", async () => {
			const staging = await w.owner.caller.environment.create({
				projectId: w.projectId,
				name: name("stage"),
			});
			const there = await newDatabase("postgres", "pgstage", staging.id);
			const links = [{ env: "DATABASE_URL", service: there.name, part: "url" as const }];

			await expect(
				resolveDatabaseLinks(w.h.db.db, w.h.deps.keyring, w.orgId, w.envId, links),
			).rejects.toThrow("no service with this name exists in this environment.");
			const own = await resolveDatabaseLinks(
				w.h.db.db,
				w.h.deps.keyring,
				w.orgId,
				staging.id,
				links,
			);
			expect(own.env.DATABASE_URL).toBe(there.conn.connectionString);
			const otherOrg = await w.h.createOrg(name("elsewhere"));
			await expect(
				resolveDatabaseLinks(w.h.db.db, w.h.deps.keyring, otherOrg, staging.id, links),
			).rejects.toThrow("no service with this name exists in this environment.");
			expect(await codeOf(() => createService(w, name("crossenv"), { databaseLinks: links }))).toBe(
				"UNPROCESSABLE_CONTENT",
			);
		});
	});

	it("aborts on a policy violation before any hub call and audits it", async () => {
		const svc = await createService(w, name("policy"));
		await w.owner.caller.settings.update({ allowedRegistries: ["ghcr.io"] });
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("Policy violation");
		expect(w.hub.calls).toHaveLength(0);
		expect((await logLines(w, deploymentId)).join("\n")).toContain("IMAGE_REGISTRY_DENIED");
		const audit = await w.h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "policy.violation"), eq(auditLog.resourceId, svc.id)));
		expect(audit).toHaveLength(1);
		expect(audit[0]?.metadata).toMatchObject({
			attempted: "deploy",
			codes: ["IMAGE_REGISTRY_DENIED"],
		});
	});

	it("fails the deployment when the build node returns an image outside the requested repository", async () => {
		const evil = [
			`attacker.example.net/evil@${DIGEST}`,
			"localhost:5001/deploys/storefront-production-shop-evil:1",
		];
		await withRemoteBuilder(async () => {
			for (const imageRef of evil) {
				w.hub.handle("build.run", () => ({ imageRef, digest: DIGEST, sizeBytes: 1 }));
				w.hub.calls.length = 0;
				const svc = await createService(w, name("shop-evil"), { source: gitSource() });
				const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
				const done = await waitForDeployment(w, deploymentId);
				expect(done.status).toBe("failed");
				expect(done.error).toContain("requested repository");
				expect(applies()).toHaveLength(0);
			}
		});
	});

	it("accepts only the exact tag it asked for from a local build", async () => {
		const evil = [
			`${LOCAL_IMAGE_PREFIX}deploys/storefront-production-shop-evil:r1-00000000`,
			`attacker.example.net/evil@${DIGEST}`,
		];
		for (const imageRef of evil) {
			w.hub.handle("build.run", () => ({ imageRef, digest: DIGEST, sizeBytes: 1 }));
			w.hub.calls.length = 0;
			const svc = await createService(w, name("local-evil"), { source: gitSource() });
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("failed");
			expect(done.error).toContain("not the requested image");
			expect(applies()).toHaveLength(0);
		}
	});

	it("does not send the git token when the provider's host no longer matches the repository", async () => {
		const api = fakeProviderApi();
		setOutboundFetch(api.fetcher);
		try {
			const gp = await w.owner.caller.gitProvider.create({
				name: name("deploy-bound"),
				kind: "gitea",
				baseUrl: "https://git.example.com",
				token: "gitea-token-1",
			});
			const svc = await createService(w, name("shop"), {
				source: gitSource({ gitProviderId: gp.id }),
			});
			// Bypass the spec check the way a rollback or an edited provider would.
			await w.h.db.db
				.update(gitProvider)
				.set({ baseUrl: "https://elsewhere.example.org" })
				.where(eq(gitProvider.id, gp.id));
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("failed");
			expect(done.error).toContain("git provider's host");
			expect(w.hub.callsOf("build.run")).toHaveLength(0);
			expect(JSON.stringify(w.hub.calls)).not.toContain("gitea-token-1");
		} finally {
			setOutboundFetch(null);
		}
	});

	it("does not send registry credentials for an image on another registry", async () => {
		const reg = await w.owner.caller.registry.create({
			name: name("pull"),
			host: "registry.pull.example.com",
			username: "u",
			password: "pull-secret-pw",
		});
		const svc = await createService(w, name("pulls"), {
			source: { type: "image", image: "registry.pull.example.com/app:1.0", registryId: reg.id },
		});
		await w.h.db.db
			.update(registry)
			.set({ host: "attacker.example.net" })
			.where(eq(registry.id, reg.id));
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("is not on the registry");
		expect(applies()).toHaveLength(0);
		expect(JSON.stringify(w.hub.calls)).not.toContain("pull-secret-pw");
	});

	it("re-checks domain uniqueness at deploy time", async () => {
		const a = await createService(w, name("dom-a"), {
			domains: [{ host: "dom-a.example.com", port: 80 }],
		});
		const b = await createService(w, name("dom-b"), {
			domains: [{ host: "dom-b.example.com", port: 80 }],
		});
		const rowA = (await w.h.db.db.select().from(service).where(eq(service.id, a.id)))[0];
		if (!rowA) throw new Error("service a is missing");
		await w.h.db.db
			.update(service)
			.set({
				spec: {
					...rowA.spec,
					domains: [{ host: "dom-b.example.com", port: 80, path: "/", https: true }],
				},
			})
			.where(eq(service.id, a.id));
		const { deploymentId } = await w.owner.caller.service.deploy({ id: b.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect((await logLines(w, deploymentId)).join("\n")).toContain("DOMAIN_IN_USE");
		expect(w.hub.calls).toHaveLength(0);
	});

	it("re-checks the environment pod security ceiling at deploy time", async () => {
		await w.owner.caller.settings.update({ allowBaselineProfile: true });
		try {
			const env = await w.owner.caller.environment.create({
				projectId: w.projectId,
				name: name("Baseline"),
				podSecurity: "baseline",
			});
			const svc = await w.owner.caller.service.create({
				environmentId: env.id,
				name: name("base"),
				spec: sampleSpec(w.nodeId, { security: { profile: "baseline" } }),
			});
			await w.h.db.db
				.update(environment)
				.set({ podSecurity: "restricted" })
				.where(eq(environment.id, env.id));
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("failed");
			expect((await logLines(w, deploymentId)).join("\n")).toContain("PROFILE_EXCEEDS_ENVIRONMENT");
			expect(w.hub.calls).toHaveLength(0);
		} finally {
			await w.owner.caller.settings.update({ allowBaselineProfile: false });
		}
	});

	it("fails with a clear message when the node is offline", async () => {
		const svc = await createService(w, name("offline"));
		w.hub.setOnline(w.nodeId, false);
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toMatch(/offline/i);
		expect(w.hub.calls).toHaveLength(0);
	});

	it("ends rolled_back when the runtime kept the previous revision, which stays active", async () => {
		const svc = await createService(w, name("roll"));
		const first = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, first.deploymentId)).status).toBe("succeeded");

		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		w.hub.handle("workload.apply", () => {
			throw new AppError(
				"RUNTIME_ERROR",
				"Deployment of revision r2 failed: readiness probe timed out. The previous revision is still serving.",
			);
		});
		const second = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, second.deploymentId);
		expect(done.status).toBe("rolled_back");
		expect(done.error).toContain("previous revision is still serving");

		const status = await w.owner.caller.service.status({ id: svc.id });
		expect(status.activeRevision?.number).toBe(1);
		expect(status.latestDeployment?.status).toBe("rolled_back");
	});

	it("ends failed when the runtime failed without a previous revision to keep", async () => {
		const svc = await createService(w, name("broken"));
		w.hub.handle("workload.apply", () => {
			throw new AppError("RUNTIME_ERROR", "Deployment of revision r1 failed: image pull denied.");
		});
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("image pull denied");
		expect((await w.owner.caller.service.status({ id: svc.id })).activeRevision).toBeNull();
	});

	it("cancels a deployment that is waiting on a node", async () => {
		const svc = await createService(w, name("cancel"));
		let started = false;
		w.hub.handle("workload.apply", async () => {
			started = true;
			await new Promise(() => {});
		});
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		await until(() => started);
		await w.owner.caller.deployment.cancel({ id: deploymentId });
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("cancelled");
		expect((await logLines(w, deploymentId)).join("\n")).toContain("cancelled");
		expect(await codeOf(() => w.owner.caller.deployment.cancel({ id: deploymentId }))).toBe(
			"CONFLICT",
		);

		// The service is free for the next deployment.
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		const next = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, next.deploymentId)).status).toBe("succeeded");
	});

	it("cancels a queued deployment without ever running it", async () => {
		const svc = await createService(w, name("cancelq"));
		const release: Array<() => void> = [];
		w.hub.handle("workload.apply", async (_n, op) => {
			await new Promise<void>((r) => release.push(r));
			return op.kind === "workload.apply" ? runningStatus(op) : {};
		});
		const first = await w.owner.caller.service.deploy({ id: svc.id });
		await until(() => release.length === 1);
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 3 } });
		const second = await w.owner.caller.service.deploy({ id: svc.id });
		await w.owner.caller.deployment.cancel({ id: second.deploymentId });
		release[0]?.();
		expect((await waitForDeployment(w, first.deploymentId)).status).toBe("succeeded");
		expect((await waitForDeployment(w, second.deploymentId)).status).toBe("cancelled");
		expect(applies()).toHaveLength(1);
	});

	it("fails deployments a previous process left running and resumes queued ones after a restart", async () => {
		const stuck = await createService(w, name("stuck"));
		const waiting = await createService(w, name("waiting"));
		const revisionOf = async (id: string) =>
			(await w.owner.caller.service.revisions({ serviceId: id })).items[0]?.id ?? "";
		const stuckId = newId("dep");
		const waitingId = newId("dep");
		await w.h.db.db.insert(deployment).values({
			id: stuckId,
			organizationId: w.orgId,
			serviceId: stuck.id,
			revisionId: await revisionOf(stuck.id),
			status: "deploying",
			trigger: "manual",
			startedAt: new Date(),
			lockedAt: new Date(),
		});
		await w.h.db.db.insert(deployment).values({
			id: waitingId,
			organizationId: w.orgId,
			serviceId: waiting.id,
			revisionId: await revisionOf(waiting.id),
			status: "queued",
			trigger: "manual",
		});

		await startDeployEngine(w.h.deps, {
			hub: () => w.hub,
			worker: { pollMs: 40, maxConcurrent: 4 },
		});

		const interrupted = await waitForDeployment(w, stuckId);
		expect(interrupted.status).toBe("failed");
		expect(interrupted.error).toContain("restarted");
		expect((await logLines(w, stuckId)).join("\n")).toContain("Interrupted");
		expect((await waitForDeployment(w, waitingId)).status).toBe("succeeded");
	});

	it("queues deployments of one service in order and never runs two at once", async () => {
		const svc = await createService(w, name("order"));
		const order: string[] = [];
		let active = 0;
		let peak = 0;
		const release: Array<() => void> = [];
		w.hub.handle("workload.apply", async (_n, op) => {
			if (op.kind !== "workload.apply") return {};
			order.push(op.workload.revisionId);
			peak = Math.max(peak, ++active);
			await new Promise<void>((r) => release.push(r));
			active--;
			return runningStatus(op);
		});
		const d1 = await w.owner.caller.service.deploy({ id: svc.id });
		await until(() => release.length === 1);
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		const d2 = await w.owner.caller.service.deploy({ id: svc.id });
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 3 } });
		const d3 = await w.owner.caller.service.deploy({ id: svc.id });

		const rows = await w.owner.caller.deployment.list({ serviceId: svc.id });
		expect(rows.items.map((r) => r.status).sort()).toEqual(["deploying", "queued", "queued"]);
		// Negative assertion (nothing else may start): there is no event to await, only a quiet period.
		await new Promise((r) => setTimeout(r, 200));
		expect(order).toHaveLength(1);

		release[0]?.();
		await until(() => release.length === 2);
		release[1]?.();
		await until(() => release.length === 3);
		release[2]?.();
		for (const d of [d1, d2, d3])
			expect((await waitForDeployment(w, d.deploymentId)).status).toBe("succeeded");
		expect(order).toEqual([
			(await waitForDeployment(w, d1.deploymentId)).revisionId,
			(await waitForDeployment(w, d2.deploymentId)).revisionId,
			(await waitForDeployment(w, d3.deploymentId)).revisionId,
		]);
		expect(peak).toBe(1);
	});

	it("runs deployments of different services at the same time", async () => {
		const a = await createService(w, name("par-a"));
		const b = await createService(w, name("par-b"));
		let active = 0;
		let peak = 0;
		const release: Array<() => void> = [];
		w.hub.handle("workload.apply", async (_n, op) => {
			peak = Math.max(peak, ++active);
			await new Promise<void>((r) => release.push(r));
			active--;
			return op.kind === "workload.apply" ? runningStatus(op) : {};
		});
		const da = await w.owner.caller.service.deploy({ id: a.id });
		const db = await w.owner.caller.service.deploy({ id: b.id });
		await until(() => release.length === 2);
		expect(peak).toBe(2);
		for (const r of release) r();
		await waitForDeployment(w, da.deploymentId);
		await waitForDeployment(w, db.deploymentId);
	});

	it("returns the pending deployment for a repeated request instead of queueing another", async () => {
		const svc = await createService(w, name("dbl"));
		const release: Array<() => void> = [];
		w.hub.handle("workload.apply", async (_n, op) => {
			await new Promise<void>((r) => release.push(r));
			return op.kind === "workload.apply" ? runningStatus(op) : {};
		});
		const [a, b] = await Promise.all([
			w.owner.caller.service.deploy({ id: svc.id }),
			w.owner.caller.service.deploy({ id: svc.id }),
		]);
		expect(a.deploymentId).toBe(b.deploymentId);
		expect([a.deduped, b.deduped].sort()).toEqual([false, true]);
		await until(() => release.length === 1);
		release[0]?.();
		await waitForDeployment(w, a.deploymentId);
		expect(
			(await w.h.db.db.select().from(deployment).where(eq(deployment.serviceId, svc.id))).length,
		).toBe(1);
	});

	it("rolls back by deploying an older revision with the image it ran with, without rebuilding", async () => {
		const svc = await createService(w, name("rb"), { source: gitSource() });
		const d1 = await w.owner.caller.service.deploy({ id: svc.id });
		const first = await waitForDeployment(w, d1.deploymentId);
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		const d2 = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, d2.deploymentId)).status).toBe("succeeded");
		const builds = w.hub.callsOf("build.run").length;
		expect(builds).toBe(2);

		const never = await w.owner.caller.service.update({
			id: svc.id,
			spec: { ...svc.spec, replicas: 5 },
		});
		expect(
			await codeOf(() =>
				w.owner.caller.service.rollback({ id: svc.id, revisionId: never.currentRevisionId ?? "" }),
			),
		).toBe("BAD_REQUEST");

		const targets = await w.owner.caller.deployment.rollbackTargets({ serviceId: svc.id });
		expect(targets.items.map((t) => [t.revision, t.active])).toEqual([
			[2, true],
			[1, false],
		]);

		const back = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: first.revisionId,
		});
		const done = await waitForDeployment(w, back.deploymentId);
		expect(done.status).toBe("succeeded");
		expect(done.trigger).toBe("rollback");
		// The rollback is a new revision (4) that copies revision 1; revision 3 was never deployed.
		expect(back.revision).toBe(4);
		expect(done.revisionId).toBe(back.revisionId);
		expect(done.revisionId).not.toBe(first.revisionId);
		expect(done.image).toBe(first.image);
		expect(done.image).not.toBe(lastBuilt);
		expect(w.hub.callsOf("build.run")).toHaveLength(builds);
		const lastApply = applies().at(-1)?.workload;
		expect(lastApply?.revisionId).toBe(back.revisionId);
		expect(lastApply?.spec.replicas).toBe(1);
		const status = await w.owner.caller.service.status({ id: svc.id });
		expect(status.activeRevision?.number).toBe(4);
		const audit = await w.h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "service.rollback"), eq(auditLog.resourceId, svc.id)));
		expect(audit).toHaveLength(1);
	});

	it("builds again instead of reusing a local image that ran on another node", async () => {
		const svc = await createService(w, name("rb-local"), { source: gitSource() });
		const d1 = await w.owner.caller.service.deploy({ id: svc.id });
		const first = await waitForDeployment(w, d1.deploymentId);
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		const d2 = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, d2.deploymentId)).status).toBe("succeeded");
		expect(isLocalImage(first.image ?? "")).toBe(true);
		const builds = w.hub.callsOf("build.run").length;

		// The image of revision 1 is on a node the revision does not target, so it cannot be reused.
		const elsewhere = await w.h.addNode(w.orgId, name("elsewhere"));
		await w.h.db.db
			.update(deployment)
			.set({ nodeId: elsewhere })
			.where(eq(deployment.id, first.id));
		const back = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: first.revisionId,
		});
		expect((await waitForDeployment(w, back.deploymentId)).status).toBe("succeeded");
		expect(w.hub.callsOf("build.run")).toHaveLength(builds + 1);
	});

	it("scans images when enabled and blocks critical findings", async () => {
		const svc = await createService(w, name("scan"));
		await w.owner.caller.settings.update({ scanImages: true });
		w.hub.handle("image.scan", () => ({
			critical: 2,
			high: 1,
			medium: 0,
			low: 0,
			top: [{ id: "CVE-2025-0001", pkg: "openssl", severity: "CRITICAL", fixedVersion: "3.0.14" }],
		}));
		const blocked = await w.owner.caller.service.deploy({ id: svc.id });
		const failed = await waitForDeployment(w, blocked.deploymentId);
		expect(failed.status).toBe("failed");
		expect(failed.error).toContain("2 critical");
		expect(w.hub.callsOf("workload.apply")).toHaveLength(0);
		expect((await logLines(w, blocked.deploymentId)).join("\n")).toContain("CVE-2025-0001");

		await w.owner.caller.settings.update({ blockCriticalVulnerabilities: false });
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		const allowed = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, allowed.deploymentId)).status).toBe("succeeded");
	});

	it("scans an image built on the node on that same node and sends no pull credentials", async () => {
		await w.owner.caller.settings.update({ scanImages: true });
		w.hub.handle("image.scan", () => ({ critical: 0, high: 0, medium: 0, low: 0, top: [] }));
		const svc = await createService(w, name("scan-local"), { source: gitSource() });
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, deploymentId)).status).toBe("succeeded");
		const [scan] = w.hub.callsOf("image.scan");
		expect(scan?.nodeId).toBe(w.nodeId);
		expect(scan?.op.kind === "image.scan" && isLocalImage(scan.op.image)).toBe(true);
		expect(scan?.op).not.toHaveProperty("pullAuth");
	});

	it("fails the scan of a local image when the node that holds it cannot scan", async () => {
		const scanner = await w.h.addNode(w.orgId, name("scanner"));
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["scan"] })
			.where(eq(node.id, scanner));
		w.hub.setOnline(scanner);
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy", "build"] })
			.where(eq(node.id, w.nodeId));
		try {
			await w.owner.caller.settings.update({ scanImages: true });
			const svc = await createService(w, name("scan-other"), { source: gitSource() });
			const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("failed");
			expect(done.error).toContain("cannot scan");
			expect(w.hub.callsOf("image.scan")).toHaveLength(0);
			expect(applies()).toHaveLength(0);
		} finally {
			await w.h.db.db
				.update(node)
				.set({ capabilities: ["deploy", "build", "scan"] })
				.where(eq(node.id, w.nodeId));
			w.hub.setOnline(scanner, false);
		}
	});

	it("restarts, stops and starts a service, and reports live status", async () => {
		const svc = await createService(w, name("life"));
		const dep = await w.owner.caller.service.deploy({ id: svc.id });
		await waitForDeployment(w, dep.deploymentId);

		await w.owner.caller.service.restart({ id: svc.id });
		expect(w.hub.callsOf("workload.restart")[0]?.op).toMatchObject({ ref: { workloadId: svc.id } });

		await w.owner.caller.service.stop({ id: svc.id });
		expect(w.hub.callsOf("workload.stop")).toHaveLength(1);
		expect((await w.owner.caller.service.get({ id: svc.id })).desiredState).toBe("stopped");

		w.hub.handle("workload.status", () => [
			{
				workloadId: svc.id,
				phase: "stopped",
				readyReplicas: 0,
				desiredReplicas: 0,
				updatedAt: new Date().toISOString(),
			},
		]);
		const stopped = await w.owner.caller.service.status({ id: svc.id });
		expect(stopped).toMatchObject({
			desiredState: "stopped",
			node: { id: w.nodeId, online: true },
			runtime: { phase: "stopped" },
		});

		const started = await w.owner.caller.service.start({ id: svc.id });
		const done = await waitForDeployment(w, started.deploymentId);
		expect(done.status).toBe("succeeded");
		expect(done.trigger).toBe("restart");
		expect(done.revisionId).toBe(dep.revisionId);
		expect((await w.owner.caller.service.get({ id: svc.id })).desiredState).toBe("running");

		w.hub.setOnline(w.nodeId, false);
		const offline = await w.owner.caller.service.status({ id: svc.id });
		expect(offline.runtime).toBeNull();
		expect(offline.runtimeNote).toMatch(/offline/i);
		expect(await codeOf(() => w.owner.caller.service.restart({ id: svc.id }))).toBe(
			"SERVICE_UNAVAILABLE",
		);
	});

	it("refuses restart and stop while a deployment is in progress", async () => {
		const svc = await createService(w, name("busy"));
		const release: Array<() => void> = [];
		w.hub.handle("workload.apply", async (_n, op) => {
			await new Promise<void>((r) => release.push(r));
			return op.kind === "workload.apply" ? runningStatus(op) : {};
		});
		const dep = await w.owner.caller.service.deploy({ id: svc.id });
		expect(await codeOf(() => w.owner.caller.service.restart({ id: svc.id }))).toBe("CONFLICT");
		expect(await codeOf(() => w.owner.caller.service.stop({ id: svc.id }))).toBe("CONFLICT");
		await until(() => release.length === 1);
		release[0]?.();
		await waitForDeployment(w, dep.deploymentId);
	});

	it("removes the workload and the service, and needs force when the node is offline", async () => {
		const svc = await createService(w, name("rm"));
		const dep = await w.owner.caller.service.deploy({ id: svc.id });
		await waitForDeployment(w, dep.deploymentId);

		w.hub.setOnline(w.nodeId, false);
		expect(await codeOf(() => w.owner.caller.service.remove({ id: svc.id }))).toBe(
			"SERVICE_UNAVAILABLE",
		);
		expect(await w.owner.caller.service.get({ id: svc.id })).toMatchObject({ id: svc.id });

		await w.owner.caller.service.remove({ id: svc.id, force: true });
		expect(await codeOf(() => w.owner.caller.service.get({ id: svc.id }))).toBe("NOT_FOUND");

		w.hub.setOnline(w.nodeId);
		const other = await createService(w, name("rm2"));
		await w.owner.caller.service.remove({ id: other.id, purgeVolumes: true });
		expect(w.hub.callsOf("workload.remove")[0]?.op).toMatchObject({
			purgeVolumes: true,
			ref: { workloadId: other.id },
		});
		const audit = await w.h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "service.delete"), eq(auditLog.resourceId, other.id)));
		expect(audit[0]?.metadata).toMatchObject({ teardown: true, purgeVolumes: true });
	});

	it("removes the workload from the old node after moving a service to another node", async () => {
		const second = await w.h.addNode(w.orgId, "second");
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, second));
		w.hub.setOnline(second);
		const svc = await createService(w, name("move"));
		await waitForDeployment(w, (await w.owner.caller.service.deploy({ id: svc.id })).deploymentId);

		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, nodeId: second } });
		const moved = await w.owner.caller.service.deploy({ id: svc.id });
		expect((await waitForDeployment(w, moved.deploymentId)).status).toBe("succeeded");
		expect(w.hub.callsOf("workload.apply").at(-1)?.nodeId).toBe(second);
		expect(w.hub.callsOf("workload.remove")).toEqual([
			expect.objectContaining({
				nodeId: w.nodeId,
				op: expect.objectContaining({ kind: "workload.remove" }),
			}),
		]);
	});

	describe("previews", () => {
		const parentSpec = (host = `shop-${++counter}.example.com`) => ({
			source: gitSource(),
			domains: [{ host, port: 80 }],
		});
		const input = (parentId: string, over: Record<string, unknown> = {}) => ({
			serviceId: parentId,
			pullRequest: 7,
			ref: "refs/pull/7/head",
			commit: "abc1234def",
			trigger: { type: "preview" as const, providerId: "gpr_x", deliveryId: "delivery-1" },
			...over,
		});

		it("clones the service into an ephemeral one, deploys it and is idempotent per pull request", async () => {
			const host = `shop-${++counter}.example.com`;
			const parent = await createService(w, name("shop"), parentSpec(host));
			const first = await w.engine.deployPreview(input(parent.id));
			expect(first.serviceId).not.toBe(parent.id);
			const done = await waitForDeployment(w, first.deploymentId);
			expect(done.status).toBe("succeeded");
			expect(done.trigger).toBe("preview");
			expect(done.commitSha).toBe("abc1234def");
			expect(w.hub.callsOf("build.run").at(-1)?.op).toMatchObject({ ref: "abc1234def" });

			const preview = await w.owner.caller.service.get({ id: first.serviceId });
			expect(preview.name).toBe(`${parent.name}-pr-7`);
			expect(preview.spec.domains.map((d) => d.host)).toEqual([`pr-7.${host}`]);
			expect(preview.spec.source).toMatchObject({ ref: "refs/pull/7/head" });
			const parentAfter = await w.owner.caller.service.get({ id: parent.id });
			expect(parentAfter.spec.domains.map((d) => d.host)).toEqual([host]);

			const again = await w.engine.deployPreview(
				input(parent.id, { ref: "refs/pull/7/merge", commit: "fff0000" }),
			);
			expect(again.serviceId).toBe(first.serviceId);
			expect(again.deploymentId).not.toBe(first.deploymentId);
			expect((await waitForDeployment(w, again.deploymentId)).status).toBe("succeeded");
			const updated = await w.owner.caller.service.get({ id: first.serviceId });
			expect(updated.spec.source).toMatchObject({ ref: "refs/pull/7/merge" });
			expect(updated.currentRevision).toBe(2);

			const listed = await w.owner.caller.deploy.previews({ serviceId: parent.id });
			expect(listed.items).toHaveLength(1);
			expect(listed.items[0]).toMatchObject({ pullRequest: 7, domains: [`pr-7.${host}`] });

			await w.engine.removePreview({ serviceId: parent.id, pullRequest: 7 });
			expect(w.hub.callsOf("workload.remove").at(-1)?.op).toMatchObject({
				purgeVolumes: true,
				ref: { workloadId: first.serviceId },
			});
			expect(await codeOf(() => w.owner.caller.service.get({ id: first.serviceId }))).toBe(
				"NOT_FOUND",
			);
			await expect(
				w.engine.removePreview({ serviceId: parent.id, pullRequest: 7 }),
			).resolves.toBeUndefined();
		});

		it("rewrites a bare localhost domain and keeps the suffix when the name is long", async () => {
			const long = "a".repeat(46);
			const parent = await createService(w, long, {
				source: gitSource(),
				domains: [{ host: "localhost", port: 80 }],
			});
			const result = await w.engine.deployPreview(input(parent.id, { pullRequest: 123 }));
			const preview = await w.owner.caller.service.get({ id: result.serviceId });
			expect(preview.name).toHaveLength(48);
			expect(preview.name.endsWith("-pr-123")).toBe(true);
			expect(preview.spec.domains[0]?.host).toBe("pr-123.localhost");
			await waitForDeployment(w, result.deploymentId);
		});

		it("rejects previews of image services, databases and previews, and bad pull request numbers", async () => {
			const image = await createService(w, name("img"));
			await expect(w.engine.deployPreview(input(image.id))).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			const parent = await createService(w, name("gp"), parentSpec());
			const preview = await w.engine.deployPreview(input(parent.id));
			await expect(
				w.engine.deployPreview(input(preview.serviceId, { pullRequest: 8 })),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await expect(
				w.engine.deployPreview(input(parent.id, { pullRequest: 0 })),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			await waitForDeployment(w, preview.deploymentId);
		});

		it("is available to users through createPreview and removePreview, audited", async () => {
			const parent = await createService(w, name("ui"), parentSpec());
			const created = await w.owner.caller.deploy.createPreview({
				serviceId: parent.id,
				pullRequest: 9,
				ref: "feature/login",
			});
			await waitForDeployment(w, created.deploymentId);
			await w.owner.caller.deploy.removePreview({ serviceId: parent.id, pullRequest: 9 });
			expect(
				await codeOf(() =>
					w.owner.caller.deploy.removePreview({ serviceId: parent.id, pullRequest: 9 }),
				),
			).toBe("NOT_FOUND");
			const audit = await w.h.db.db
				.select()
				.from(auditLog)
				.where(eq(auditLog.resourceId, created.serviceId));
			expect(audit.map((a) => [a.action, a.actorType]).sort()).toEqual([
				["service.create", "system"],
				["service.delete", "user"],
				["service.deploy", "user"],
			]);
		});
	});

	it("marks a running deployment interrupted when the control plane shuts down", async () => {
		const svc = await createService(w, name("shutdown"));
		let started = false;
		w.hub.handle("workload.apply", async () => {
			started = true;
			await new Promise(() => {});
		});
		const { deploymentId } = await w.owner.caller.service.deploy({ id: svc.id });
		await until(() => started);
		await stopDeployEngine();
		const done = await waitForDeployment(w, deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toContain("shutting down");
	});
});
