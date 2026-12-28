import { describe, expect, it } from "vitest";
import { buildTemplate } from "../src/convert";
import { TemplateDefinitionError, UnsupportedConstructError } from "../src/errors";
import { seededRandom } from "./seeded";

const build = (compose: string, toml = "") =>
	buildTemplate(
		{ id: "t", compose, toml },
		{ projectSlug: "demo", nodeId: "nod_1", random: seededRandom("t") },
	);

const svc = (body: string) =>
	`services:\n  app:\n    image: nginx:1.27\n${body
		.split("\n")
		.map((l) => `    ${l}`)
		.join("\n")}\n`;

describe("unsupported constructs throw a descriptive error", () => {
	it.each([
		["privileged mode", "privileged: true", /privileged/],
		["docker socket", "volumes:\n  - /var/run/docker.sock:/var/run/docker.sock", /Docker socket/],
		["relative bind mount", "volumes:\n  - ./conf:/etc/conf", /bind mount/],
		["absolute bind mount", "volumes:\n  - /srv/data:/data", /bind mount/],
		["host networking", "network_mode: host", /network/],
		["build context", "build: .", /building from a source context/],
		["extra capabilities", "cap_add:\n  - SYS_ADMIN", /capabilities/],
		["host port publishing", "ports:\n  - '8080:80'", /host port/],
		["bind on a host address", "ports:\n  - '127.0.0.1:8080:80'", /host port/],
		["devices", "devices:\n  - /dev/dri:/dev/dri", /devices/],
		["root user", "user: '0:0'", /root/],
		["named user without a known uid", "user: appuser", /not numeric/],
		["one-shot jobs", "restart: 'no'", /one-shot/],
		[
			"init containers",
			"depends_on:\n  migrate:\n    condition: service_completed_successfully",
			/one-shot/,
		],
		["other env files", "env_file:\n  - ./secrets.env", /\.env/],
		["tmpfs", "tmpfs:\n  - /tmp", /tmpfs/],
		["unknown keys", "something_new: true", /not supported/],
		["s6 images that must be root", "image: lscr.io/linuxserver/sonarr:latest", /root/],
	])("%s", (_label, body, message) => {
		const compose = body.startsWith("image:") ? `services:\n  app:\n    ${body}\n` : svc(body);
		let error: unknown;
		try {
			build(compose);
		} catch (e) {
			error = e;
		}
		expect(error).toBeInstanceOf(UnsupportedConstructError);
		expect((error as Error).message).toMatch(message);
	});

	it("volumes shared between services", () => {
		const compose = `services:
  a:
    image: nginx:1.27
    volumes: ["shared:/x"]
  b:
    image: nginx:1.27
    volumes: ["shared:/y"]
volumes:
  shared: {}
`;
		expect(() => build(compose)).toThrow(/shared between services/);
	});

	it("volumes using other drivers or driver options", () => {
		const base = (v: string) =>
			`services:\n  a:\n    image: nginx:1.27\n    volumes: ["d:/x"]\nvolumes:\n  d: ${v}\n`;
		expect(() => build(base("{ driver: nfs }"))).toThrow(/driver/);
		expect(() => build(base("{ driver_opts: { type: none, o: bind, device: /srv } }"))).toThrow(
			/driver options/,
		);
		expect(() => build(base("{ external: true }"))).toThrow(/external/);
	});

	it("generated secrets embedded in a command line", () => {
		const compose = `services:
  app:
    image: nginx:1.27
    command: ["serve", "--key=\${KEY}"]
`;
		const toml = `[config]\nenv = ["KEY=\${password:24}"]\n`;
		expect(() => build(compose, toml)).toThrow(/command line/);
	});

	it("services that depend on a service that does not exist", () => {
		expect(() => build(svc("depends_on: [ghost]"))).toThrow(TemplateDefinitionError);
	});

	it("circular dependencies", () => {
		const compose = `services:
  a:
    image: nginx:1.27
    depends_on: [b]
  b:
    image: nginx:1.27
    depends_on: [a]
`;
		expect(() => build(compose)).toThrow(/circular/);
	});

	it("unknown template variables and malformed definitions", () => {
		expect(() =>
			build(svc(""), `[config]\nenv = ["A=\${missing}"]\n`.replace("A=${missing}", "A=${missing}")),
		).not.toThrow(); // env values may reference .env entries that compose resolves later
		expect(() => build(svc(""), `[variables]\nx = "\${nope}"\n`)).toThrow(/unknown variable/);
		expect(() => build(svc(""), `[variables]\na = "\${b}"\nb = "\${a}"\n`)).toThrow(
			/references itself/,
		);
		expect(() => build(svc(""), "this is = not toml [")).toThrow(/template\.toml/);
		expect(() => build("services: {}\nfoo: [")).toThrow(/docker-compose\.yml/);
		expect(() => build("version: '3'\n")).toThrow(/no services/);
	});
});

describe("supported constructs", () => {
	it("maps entrypoint/command, health, workdir, ports, volumes and numeric users", () => {
		const r = build(`services:
  app:
    image: ghcr.io/acme/app:2.1.0
    restart: always
    init: true
    entrypoint: ["/bin/entry", "--flag"]
    command: sh -c "run --port 8080"
    working_dir: /srv
    user: "2000:3000"
    expose: ["8080", "9090/udp"]
    ports: ["7000"]
    volumes:
      - data:/var/lib/app:ro
      - /cache
    healthcheck:
      test: ["CMD-SHELL", "curl -f http://localhost:8080/ || exit 1"]
      interval: 1m30s
      timeout: 10s
      retries: 50
      start_period: 5m
volumes:
  data: {}
`);
		const spec = r.services[0]?.spec;
		expect(spec?.command).toEqual(["/bin/entry", "--flag"]);
		expect(spec?.args).toEqual(["sh", "-c", "run --port 8080"]);
		expect(spec?.workdir).toBe("/srv");
		expect(spec?.security).toMatchObject({ runAsUser: 2000, runAsGroup: 3000 });
		expect(spec?.ports).toEqual(
			expect.arrayContaining([
				{ container: 8080, protocol: "tcp" },
				{ container: 9090, protocol: "udp" },
				{ container: 7000, protocol: "tcp" },
			]),
		);
		expect(spec?.volumes?.map((v) => v.name)).toEqual(["data", "data-cache"]);
		expect(spec?.health).toMatchObject({
			type: "cmd",
			command: ["sh", "-c", "curl -f http://localhost:8080/ || exit 1"],
			intervalSec: 90,
			timeoutSec: 10,
			retries: 20,
			startPeriodSec: 300,
		});
		expect(r.notes.join("\n")).toMatch(/read-only/);
		expect(spec?.exposure).toBe("internal");
	});

	it("turns secret-like keys, credential URLs and literal passwords into secrets, not env", () => {
		const r = build(
			`services:
  app:
    image: nginx:1.27
    environment:
      DB_PASSWORD: hunter2hunter2
      DATABASE_URL: postgres://u:pw@db:5432/x
      API_TOKEN: \${T}
      LOG_LEVEL: debug
      PASSWORD_FILE: /run/pw
      JWT_EXPIRY: "3600"
      EMPTY_SECRET: ""
`,
			`[config]\nenv = ["T=\${hash:40}"]\n`,
		);
		const spec = r.services[0]?.spec;
		expect(spec?.env).toEqual({
			LOG_LEVEL: "debug",
			PASSWORD_FILE: "/run/pw",
			JWT_EXPIRY: "3600",
			EMPTY_SECRET: "",
		});
		expect(spec?.secretEnv?.map((e) => e.name).sort()).toEqual([
			"API_TOKEN",
			"DATABASE_URL",
			"DB_PASSWORD",
		]);
		const byName = Object.fromEntries(r.generatedSecrets.map((s) => [s.name, s.value]));
		expect(Object.values(byName)).toEqual(
			expect.arrayContaining(["hunter2hunter2", "postgres://u:pw@db:5432/x"]),
		);
		expect(r.notes.join("\n")).toMatch(/fixed value/);
	});

	it("resolves compose interpolation against the template env and injects env_file", () => {
		const r = build(
			`services:
  app:
    image: nginx:1.27
    env_file: .env
    environment:
      GREETING: "hi \${NAME:-nobody} \${MISSING}"
`,
			`[config]\nenv = ["NAME=ada", "TIER=gold"]\n`,
		);
		expect(r.services[0]?.spec.env).toEqual({ NAME: "ada", TIER: "gold", GREETING: "hi ada " });
		expect(r.notes.join("\n")).toMatch(/MISSING is not set/);
	});

	it("rewrites hostnames of renamed services (underscores) in connection strings only", () => {
		const r = build(
			`services:
  my_db:
    image: postgres:16-alpine
  app:
    image: nginx:1.27
    depends_on: [my_db]
    environment:
      DB_HOST: my_db
      POSTGRES_USER: my_db
      URL: http://x/my_db
      DSN: tcp://my_db:5432
`,
		);
		const app = r.services.find((s) => s.name === "app");
		expect(r.services.map((s) => s.name)).toEqual(["my-db", "app"]);
		expect(app?.spec.env).toMatchObject({
			DB_HOST: "my-db",
			POSTGRES_USER: "my_db",
			URL: "http://x/my_db",
		});
		// DSN is secret-like, so the rewritten value lands in a secret rather than env.
		expect(r.generatedSecrets.map((s) => s.value)).toEqual(["tcp://my-db:5432"]);
		expect(app?.spec.env?.DSN).toBeUndefined();
	});

	it("ignores restart-only and cosmetic options without failing", () => {
		expect(() =>
			build(
				svc(
					"restart: unless-stopped\ntty: true\nstdin_open: true\nlogging:\n  driver: json-file\nplatform: linux/amd64\nprivileged: false",
				),
			),
		).not.toThrow();
	});
});

describe("config.mounts become config mounts", () => {
	const mounts = (files: Record<string, string>) =>
		Object.entries(files)
			.map(([p, c]) => `[[config.mounts]]\nfilePath = "${p}"\ncontent = """${c}"""\n`)
			.join("\n");
	const first = (compose: string, toml: string) => {
		const spec = build(compose, toml).services[0]?.spec;
		if (!spec) throw new Error("no service");
		return spec;
	};

	it("maps a whole-directory bind to a config mount", () => {
		const spec = first(
			svc("volumes:\n  - ../files/conf:/etc/app:ro"),
			mounts({ "/conf/a.yml": "a: 1\n", "/conf/b.yml": "b: 2\n" }),
		);
		expect(spec.volumes).toEqual([]);
		expect(spec.configMounts).toEqual([
			{
				mountPath: "/etc/app",
				files: [
					{ name: "a.yml", content: "a: 1\n" },
					{ name: "b.yml", content: "b: 2\n" },
				],
			},
		]);
	});

	it("maps a single-file bind into a dedicated directory, named after the container file", () => {
		const spec = first(
			svc("volumes:\n  - ../files/config.yaml:/config/app.yaml"),
			mounts({ "config.yaml": "x" }),
		);
		expect(spec.configMounts).toEqual([
			{ mountPath: "/config", files: [{ name: "app.yaml", content: "x" }] },
		]);
	});

	it("refuses a single-file bind into an image directory", () => {
		const call = () =>
			build(svc("volumes:\n  - ../files/p.yml:/etc/prometheus/p.yml"), mounts({ "p.yml": "x" }));
		expect(call).toThrow(UnsupportedConstructError);
		expect(call).toThrow(/hide the other files/);
	});

	it("stores content with generated values as a secret file", () => {
		const toml = `[variables]\npw = "\${password:16}"\n\n${mounts({ "conf/s.yml": "key: ${pw}\nname: ${domain}\n" })}`;
		const t = build(svc("volumes:\n  - ../files/conf:/etc/app"), toml);
		const file = t.services[0]?.spec.configMounts?.[0]?.files[0];
		expect(file).toMatchObject({ name: "s.yml", secret: true });
		expect(file && "content" in file).toBe(false);
		const secret = t.generatedSecrets.find((g) => g.value.includes("key: "));
		expect(secret).toBeDefined();
		expect(secret?.value).toMatch(/^key: \S{16}\nname: \S+\n$/);
		expect(file && "secretName" in file ? file.secretName : null).toBe(secret?.name);
	});

	it("interpolates non-secret variables into plain files", () => {
		const toml = `[variables]\nname = "demo"\n\n${mounts({ "conf/a.yml": "n: ${name}\nkeep: ${unknown}\n" })}`;
		const spec = first(svc("volumes:\n  - ../files/conf:/etc/app"), toml);
		expect(spec.configMounts?.[0]?.files[0]).toEqual({
			name: "a.yml",
			content: "n: demo\nkeep: ${unknown}\n",
		});
	});

	it("refuses nested paths below the mounted directory", () => {
		expect(() =>
			build(svc("volumes:\n  - ../files/conf:/etc/app"), mounts({ "conf/sub/a.yml": "x" })),
		).toThrow(/nested/);
	});

	it("refuses invalid file names", () => {
		expect(() =>
			build(svc("volumes:\n  - ../files/conf:/etc/app"), mounts({ "conf/a b.yml": "x" })),
		).toThrow(/not a valid flat file name/);
	});

	it("refuses scripts", () => {
		expect(() =>
			build(svc("volumes:\n  - ../files/conf:/etc/app"), mounts({ "conf/run.sh": "x" })),
		).toThrow(/not executable/);
	});

	it("refuses oversized content", () => {
		const big = "a".repeat(200 * 1024);
		expect(() =>
			build(svc("volumes:\n  - ../files/conf:/etc/app"), mounts({ "conf/a": big, "conf/b": big })),
		).toThrow(/byte limit/);
	});

	it("refuses forbidden mount paths", () => {
		expect(() =>
			build(svc("volumes:\n  - ../files/conf:/proc/app"), mounts({ "conf/a.yml": "x" })),
		).toThrow(TemplateDefinitionError);
	});

	it("refuses binds that match no config file", () => {
		expect(() => build(svc("volumes:\n  - ../files/data:/data"), "")).toThrow(/config\.mounts/);
	});
});
