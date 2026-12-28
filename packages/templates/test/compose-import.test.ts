import { describe, expect, it } from "vitest";
import { convertCompose } from "../src/compose-import";
import { DOTENV_MASK, maskDotenv, parseDotenv, redactDotenv, unmaskDotenv } from "../src/dotenv";

const base = { stackSlug: "shop", projectSlug: "demo", nodeId: "nod_1" } as const;
const git = {
	repoUrl: "https://git.example.com/acme/shop",
	ref: "main",
	gitProviderId: "gpr_1",
	composePath: "docker-compose.yml",
};

const run = (yaml: string, extra: Partial<Parameters<typeof convertCompose>[0]> = {}) =>
	convertCompose({ ...base, yaml, ...extra });

const blockedBy = (yaml: string, extra: Partial<Parameters<typeof convertCompose>[0]> = {}) =>
	run(yaml, extra).issues.filter((i) => i.severity === "error");

describe("mapping", () => {
	const yaml = `
services:
  web:
    image: nginx:1.27
    ports: ["80"]
    environment:
      GREETING: "hello \${NAME:-world}"
      DB_HOST: db
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready"]
      interval: 5s
volumes:
  pgdata: {}
`;

	it("converts every service and orders them by dependency", () => {
		const r = run(yaml, { envText: "DB_PASSWORD=s3cr3t-value\nNAME=acme" });
		expect(r.ok).toBe(true);
		expect(r.services.map((s) => s.name)).toEqual(["db", "web"]);
		const web = r.services[1];
		expect(web?.dependsOn).toEqual(["db"]);
		expect(web?.spec.env.GREETING).toBe("hello acme");
		expect(web?.spec.ports).toEqual([{ container: 80, protocol: "tcp" }]);
		expect(web?.spec.exposure).toBe("internal");
		const db = r.services[0];
		expect(db?.spec.volumes.map((v) => v.name)).toEqual(["pgdata"]);
		expect(db?.spec.health).toMatchObject({ type: "cmd", intervalSec: 5 });
	});

	it("turns credentials into environment secrets and keeps the value out of the spec", () => {
		const r = run(yaml, { envText: "DB_PASSWORD=s3cr3t-value" });
		const db = r.services.find((s) => s.name === "db");
		expect(db?.spec.secretEnv).toEqual([
			{ name: "POSTGRES_PASSWORD", secretName: "demo-shop-DB_PASSWORD" },
		]);
		expect(JSON.stringify(r.services)).not.toContain("s3cr3t-value");
		expect(r.secrets).toEqual([{ name: "demo-shop-DB_PASSWORD", value: "s3cr3t-value" }]);
	});

	it("reports variable references with their state", () => {
		const r = run(yaml, { envText: "DB_PASSWORD=x1234567" });
		expect(r.envRefs).toEqual([
			{
				name: "DB_PASSWORD",
				services: ["db"],
				required: false,
				hasDefault: false,
				defined: true,
				secret: true,
			},
			{
				name: "NAME",
				services: ["web"],
				required: false,
				hasDefault: true,
				defined: false,
				secret: false,
			},
		]);
	});

	it("applies the name prefix and rewrites host references to it", () => {
		const r = run(yaml, { namePrefix: "shop", envText: "DB_PASSWORD=x1234567" });
		expect(r.services.map((s) => s.name)).toEqual(["shop-db", "shop-web"]);
		expect(r.services[1]?.spec.env.DB_HOST).toBe("shop-db");
		expect(r.services[1]?.dependsOn).toEqual(["shop-db"]);
	});

	it("injects the stack environment through env_file", () => {
		const r = run("services:\n  app:\n    image: nginx\n    env_file: [./.env]\n", {
			envText: "MODE=prod\nAPI_TOKEN=testtesttest",
		});
		expect(r.ok).toBe(true);
		expect(r.services[0]?.spec.env).toEqual({ MODE: "prod" });
		expect(r.services[0]?.spec.secretEnv.map((s) => s.name)).toEqual(["API_TOKEN"]);
	});

	it("fails a required variable that is not set", () => {
		const r = run(
			"services:\n  app:\n    image: nginx\n    environment:\n      A: ${MUST:?set it}\n",
		);
		expect(r.ok).toBe(false);
		expect(r.issues[0]?.reason).toContain("MUST");
		expect(r.envRefs[0]).toMatchObject({ name: "MUST", required: true, defined: false });
	});
});

describe("blocked constructs are reported, never dropped", () => {
	it.each([
		["privileged", "privileged: true", "privileged"],
		["host network", "network_mode: host", "network"],
		["docker socket", "volumes:\n  - /var/run/docker.sock:/var/run/docker.sock", "Docker socket"],
		["host bind mount", "volumes:\n  - /srv/data:/data", "bind mount"],
		["relative bind mount", "volumes:\n  - ./conf:/etc/conf", "bind mount"],
		[
			"long-form bind mount",
			"volumes:\n  - type: bind\n    source: /srv\n    target: /data",
			"named volumes only",
		],
		["extra capabilities", "cap_add: [SYS_ADMIN]", "capabilities"],
		["devices", "devices: ['/dev/dri:/dev/dri']", "devices"],
		["host pid", "pid: host", "pid"],
		["host ipc", "ipc: host", "ipc"],
		["security options", "security_opt: ['seccomp:unconfined']", "security"],
		["root user", "user: '0'", "root"],
		["one-shot services", "restart: 'no'", "one-shot"],
		["unknown keys", "something_new: true", "not supported"],
		["extends", "extends: { service: other }", "not supported"],
		["sysctls", "sysctls: { net.core.somaxconn: 1 }", "sysctls"],
		["profiles", "profiles: [debug]", "profiles"],
	])("%s", (_label, body, reason) => {
		const yaml = `services:\n  app:\n    image: nginx:1.27\n${body
			.split("\n")
			.map((l) => `    ${l}`)
			.join("\n")}\n`;
		const r = run(yaml);
		expect(r.ok).toBe(false);
		expect(r.services).toEqual([]);
		expect(r.issues.some((i) => i.severity === "error" && i.reason.includes(reason))).toBe(true);
	});

	it("reports every blocked construct of every service, not just the first", () => {
		const errors = blockedBy(
			"services:\n  a:\n    image: x\n    privileged: true\n    network_mode: host\n  b:\n    image: y\n    pid: host\n",
		);
		expect(errors.map((e) => e.construct).sort()).toEqual([
			"a.network_mode",
			"a.privileged",
			"b.pid",
		]);
	});

	it("reports every bad mount of a service, not only the first", () => {
		const r = run(
			"services:\n  db:\n    image: x\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n      - ./data:/data\n      - /srv:/srv\n",
		);
		const reasons = r.issues.filter((i) => i.construct === "db.volumes").map((i) => i.reason);
		expect(reasons).toHaveLength(3);
		expect(reasons.some((x) => x.includes("Docker socket"))).toBe(true);
		expect(reasons.filter((x) => x.includes("bind mount"))).toHaveLength(2);
	});

	it("blocks one service without hiding the others", () => {
		const r = run(
			"services:\n  good:\n    image: nginx\n  bad:\n    image: nginx\n    privileged: true\n",
		);
		expect(r.ok).toBe(false);
		expect(r.services.map((s) => s.name)).toEqual(["good"]);
	});

	it("accepts privileged: false", () => {
		expect(run("services:\n  app:\n    image: nginx\n    privileged: false\n").ok).toBe(true);
	});

	it("blocks configs, secrets and external or driver volumes at the top level", () => {
		const r = run(
			"services:\n  app:\n    image: nginx\nconfigs:\n  c: { file: ./c }\nsecrets:\n  s: { file: ./s }\nvolumes:\n  ext: { external: true }\n  nfs: { driver: nfs }\n  bind: { driver_opts: { type: none, o: bind, device: /srv } }\n",
		);
		expect(r.issues.map((i) => i.construct).sort()).toEqual(
			["volumes.bind", "configs", "secrets", "volumes.ext", "volumes.nfs"].sort(),
		);
	});

	it("blocks unknown top-level keys but ignores extension fields", () => {
		const r = run("x-common: &c { image: nginx }\nsomething: 1\nservices:\n  app:\n    <<: *c\n");
		expect(r.issues.filter((i) => i.severity === "error").map((i) => i.construct)).toEqual([
			"something",
		]);
		expect(r.services[0]?.spec.source).toMatchObject({ image: "nginx:latest" });
	});

	it("rejects a volume used but not declared", () => {
		expect(
			blockedBy("services:\n  app:\n    image: nginx\n    volumes: ['ghost:/x']\n")[0]?.reason,
		).toContain("not declared");
	});

	it("rejects a dependency cycle and an unknown dependency", () => {
		expect(
			blockedBy(
				"services:\n  a:\n    image: x\n    depends_on: [b]\n  b:\n    image: x\n    depends_on: [a]\n",
			)[0]?.reason,
		).toContain("circular");
		expect(
			blockedBy("services:\n  a:\n    image: x\n    depends_on: [ghost]\n")[0]?.reason,
		).toContain("ghost");
	});
});

describe("ignored options are warnings", () => {
	it("keeps the service and says what was dropped", () => {
		const r = run(
			"services:\n  app:\n    image: nginx\n    container_name: fixed\n    labels: { a: b }\n    restart: always\n    ports: ['8080:80']\nnetworks:\n  front: {}\n",
		);
		expect(r.ok).toBe(true);
		expect(r.issues.every((i) => i.severity === "warning")).toBe(true);
		expect(r.issues.map((i) => i.construct).sort()).toEqual([
			"app.container_name",
			"app.labels",
			"app.ports",
			"networks",
		]);
		expect(r.issues.find((i) => i.construct === "app.ports")?.reason).toMatch(
			/host port mapping 8080:80 is not published/,
		);
		expect(r.notes.join("\n")).toMatch(/restart is ignored/);
		expect(r.services[0]?.spec.ports).toEqual([{ container: 80, protocol: "tcp" }]);
		expect(r.services[0]?.spec.ports[0]).not.toHaveProperty("publish");
	});
});

describe("build", () => {
	const build = (body: string, composePath = "docker-compose.yml") =>
		run(`services:\n  app:\n${body}`, { git: { ...git, composePath } });

	it("maps a build to a git source of the same repository", () => {
		const r = build(
			"    build:\n      context: ./api\n      dockerfile: docker/Dockerfile\n      target: prod\n      args:\n        NODE_ENV: production\n        VERSION: '1.2'\n",
		);
		expect(r.ok).toBe(true);
		expect(r.services[0]?.built).toBe(true);
		expect(r.services[0]?.spec.source).toEqual({
			type: "git",
			repoUrl: git.repoUrl,
			ref: "main",
			gitProviderId: "gpr_1",
			rootDir: "api",
			build: {
				type: "dockerfile",
				dockerfilePath: "docker/Dockerfile",
				target: "prod",
				args: { NODE_ENV: "production", VERSION: "1.2" },
			},
		});
	});

	it("accepts the short form and keeps image-only services on images", () => {
		const r = run("services:\n  app:\n    build: .\n  cache:\n    image: redis:7\n", { git });
		expect(r.services.find((s) => s.name === "app")?.spec.source).toMatchObject({
			type: "git",
			rootDir: ".",
		});
		expect(r.services.find((s) => s.name === "cache")?.spec.source).toEqual({
			type: "image",
			image: "redis:7",
		});
	});

	it("resolves the context relative to the compose file", () => {
		const r = build("    build: ../app\n", "deploy/docker-compose.yml");
		expect(r.services[0]?.spec.source).toMatchObject({ rootDir: "app" });
	});

	it.each([
		["parent of the repository", "    build: ..\n", "docker-compose.yml"],
		["parent of a subdirectory compose file", "    build: ../../x\n", "deploy/docker-compose.yml"],
		["absolute path", "    build: /etc\n", "docker-compose.yml"],
		["home directory", "    build: ~/src\n", "docker-compose.yml"],
		["traversal in the middle", "    build: ./a/../../b\n", "docker-compose.yml"],
		["remote URL", "    build: https://github.com/x/y.git\n", "docker-compose.yml"],
		["git@ context", "    build: git@github.com:x/y.git\n", "docker-compose.yml"],
		["backslashes", "    build: '..\\\\x'\n", "docker-compose.yml"],
	])("blocks an unsafe context: %s", (_label, body, composePath) => {
		const r = build(body, composePath);
		expect(r.ok).toBe(false);
		expect(
			r.issues.some((i) => i.severity === "error" && i.construct === "app.build.context"),
		).toBe(true);
	});

	it("blocks a Dockerfile outside the context", () => {
		expect(build("    build:\n      context: .\n      dockerfile: ../Dockerfile\n").ok).toBe(false);
		expect(build("    build:\n      context: .\n      dockerfile: /etc/Dockerfile\n").ok).toBe(
			false,
		);
	});

	it.each([
		["inline Dockerfile", "dockerfile_inline: 'FROM x'"],
		["additional contexts", "additional_contexts: { a: ../x }"],
		["ssh", "ssh: [default]"],
		["secrets", "secrets: [s]"],
		["host network builds", "network: host"],
		["entitlements", "entitlements: [network.host]"],
	])("blocks %s", (_label, line) => {
		const r = build(`    build:\n      context: .\n      ${line}\n`);
		expect(r.ok).toBe(false);
	});

	it("blocks credentials in build args", () => {
		const r = build("    build:\n      context: .\n      args:\n        NPM_TOKEN: testtesttest\n");
		expect(r.ok).toBe(false);
		expect(r.issues[0]?.reason).toContain("credential");
	});

	it("cannot build from a pasted file", () => {
		const r = run("services:\n  app:\n    build: .\n");
		expect(r.ok).toBe(false);
		expect(r.issues[0]?.reason).toContain("git repository");
	});

	it("ignores cosmetic build keys with a note", () => {
		const r = build("    build:\n      context: .\n      cache_from: [x]\n");
		expect(r.ok).toBe(true);
		expect(r.notes.join("\n")).toContain("build.cache_from is ignored");
	});
});

describe("hostile input", () => {
	it("refuses a billion-laughs document", () => {
		const bomb = [
			"a: &a ['lol','lol','lol','lol','lol','lol','lol','lol','lol']",
			"b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]",
			"c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]",
			"d: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]",
			"e: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d]",
			"f: &f [*e,*e,*e,*e,*e,*e,*e,*e,*e]",
			"services:\n  app:\n    image: nginx\n    x-bomb: *f",
		].join("\n");
		const r = run(bomb);
		expect(r.ok).toBe(false);
		expect(r.issues[0]?.construct).toBe("yaml");
		expect(r.issues[0]?.reason).toMatch(/alias/i);
	});

	it("refuses an oversized file before parsing it", () => {
		const r = run(`services:\n  app:\n    image: nginx\n# ${"x".repeat(256 * 1024)}\n`);
		expect(r.ok).toBe(false);
		expect(r.issues[0]?.reason).toContain("256 KiB");
	});

	it("refuses an oversized environment", () => {
		const r = run("services:\n  app:\n    image: nginx\n", {
			envText: `A=${"x".repeat(70 * 1024)}`,
		});
		expect(r.ok).toBe(false);
		expect(r.issues.some((i) => i.construct === ".env")).toBe(true);
	});

	it("refuses very deep nesting without crashing", () => {
		const deep = `${"[".repeat(5000)}${"]".repeat(5000)}`;
		const r = run(`services:\n  app:\n    image: nginx\n    x-deep: ${deep}\n`);
		expect(r.ok).toBe(false);
		expect(r.issues[0]?.reason).toMatch(/deep/i);
	});

	it("refuses too many services", () => {
		const yaml = `services:\n${Array.from({ length: 51 }, (_, i) => `  s${i}:\n    image: nginx\n`).join("")}`;
		const r = run(yaml);
		expect(r.ok).toBe(false);
		expect(r.issues[0]?.reason).toContain("more than 50");
	});

	it("refuses duplicate keys, invalid YAML and documents without services", () => {
		expect(run("services:\n  a:\n    image: x\n  a:\n    image: y\n").ok).toBe(false);
		expect(run("services: [").ok).toBe(false);
		expect(run("hello: world").ok).toBe(false);
		expect(run("").ok).toBe(false);
		expect(run("services: {}").ok).toBe(false);
	});

	it("treats a __proto__ key as an unknown option", () => {
		const r = run("services:\n  app:\n    image: nginx\n    __proto__: { x: 1 }\n");
		expect(r.ok).toBe(false);
		expect(({} as Record<string, unknown>).x).toBeUndefined();
	});

	it("rejects service names that are not valid slugs", () => {
		const r = run("services:\n  'Bad Name!':\n    image: nginx\n");
		expect(r.ok).toBe(false);
	});

	it("rejects a malformed stack slug", () => {
		expect(
			convertCompose({ ...base, stackSlug: "Bad Slug", yaml: "services:\n  a:\n    image: x\n" })
				.ok,
		).toBe(false);
	});
});

describe("dotenv", () => {
	it("parses quotes, comments, export and multi-line values", () => {
		const text = [
			"# comment",
			"A=1",
			"export B='two words'",
			'C="line\\nbreak"',
			"D=value # trailing",
			'KEY="-----BEGIN',
			"abc==",
			'-----END"',
			"bad line",
			"1X=no",
		].join("\n");
		const { entries, problems } = parseDotenv(text);
		expect(Object.fromEntries(entries.map((e) => [e.key, e.value]))).toEqual({
			A: "1",
			B: "two words",
			C: "line\nbreak",
			D: "value",
			KEY: "-----BEGIN\nabc==\n-----END",
		});
		expect(problems.map((p) => p.line)).toEqual([9, 10]);
	});

	it("later entries win and the size is capped", () => {
		expect(parseDotenv("A=1\nA=2").entries).toEqual([{ key: "A", value: "2" }]);
		expect(parseDotenv(`A=${"x".repeat(70 * 1024)}`).problems).toHaveLength(1);
	});

	it("redacts credential entries including multi-line ones", () => {
		const text = [
			"MODE=prod",
			"# keep",
			'PRIVATE_KEY="-----BEGIN',
			"abc==",
			'-----END"',
			"DB_PASSWORD=hunter22",
			"PORT=80",
		].join("\n");
		const r = redactDotenv(text);
		expect(r.secretKeys).toEqual(["PRIVATE_KEY", "DB_PASSWORD"]);
		expect(r.text).toBe("MODE=prod\n# keep\nPORT=80");
		expect(r.text).not.toContain("abc==");
	});

	it("drops unreadable lines instead of keeping them", () => {
		expect(redactDotenv('SECRET_KEY="never closed\nmore\nlines').text).toBe("");
	});

	it("masks credentials for display and restores them on save", () => {
		const stored = 'MODE=prod\nDB_PASSWORD=hunter22\nAPI_TOKEN="a b c"';
		const shown = maskDotenv(stored);
		expect(shown).toBe(`MODE=prod\nDB_PASSWORD=${DOTENV_MASK}\nAPI_TOKEN=${DOTENV_MASK}`);
		const edited = `${shown}\nNEW=1`;
		const back = unmaskDotenv(edited, stored);
		expect(back.unresolved).toEqual([]);
		expect(parseDotenv(back.text).entries).toEqual([
			{ key: "MODE", value: "prod" },
			{ key: "DB_PASSWORD", value: "hunter22" },
			{ key: "API_TOKEN", value: "a b c" },
			{ key: "NEW", value: "1" },
		]);
	});

	it("reports a masked key that has no stored value", () => {
		expect(unmaskDotenv(`OTHER_PASSWORD=${DOTENV_MASK}`, "A=1")).toEqual({
			text: "",
			unresolved: ["OTHER_PASSWORD"],
		});
	});
});
