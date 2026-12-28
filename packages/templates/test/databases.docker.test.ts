import { execFileSync, spawnSync } from "node:child_process";
import { ServiceSpecSchema } from "@wcws/shared";
import { afterAll, describe, expect, it } from "vitest";
import { buildDatabaseSpec, databaseCatalog } from "../src/index";

function dockerAvailable(): boolean {
	try {
		execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
			stdio: "pipe",
			timeout: 10_000,
		});
		return true;
	} catch {
		return false;
	}
}
const available = dockerAvailable();
const PASSWORD = "test-db-".repeat(3);
const RUN = `wcws-tpl-dbtest-${process.pid}`;

const docker = (args: string[], timeout = 120_000) =>
	spawnSync("docker", args, { encoding: "utf8", timeout });

// What each engine must be able to answer, authenticated as the app user, inside the container.
const queries: Record<string, (user: string, db: string) => string[]> = {
	postgres: (u, d) => [
		"sh",
		"-c",
		`PGPASSWORD=${PASSWORD} psql -h 127.0.0.1 -U ${u} -d ${d} -tAc 'select 41+1'`,
	],
	mysql: (u, d) => [
		"sh",
		"-c",
		`mysql -h 127.0.0.1 -u ${u} --password=${PASSWORD} ${d} -N -e 'select 41+1'`,
	],
	mariadb: (u, d) => [
		"sh",
		"-c",
		`mariadb -h 127.0.0.1 -u ${u} --password=${PASSWORD} ${d} -N -e 'select 41+1'`,
	],
	mongo: (u, d) => [
		"mongosh",
		"--quiet",
		"-u",
		u,
		"-p",
		PASSWORD,
		"--authenticationDatabase",
		"admin",
		d,
		"--eval",
		"41+1",
	],
	redis: () => ["sh", "-c", `REDISCLI_AUTH=${PASSWORD} redis-cli eval "return 41+1" 0`],
};

const created: string[] = [];
afterAll(() => {
	for (const name of created.filter((n) => !n.startsWith("vol:"))) docker(["rm", "-f", name]);
	for (const name of created.filter((n) => n.startsWith("vol:")))
		docker(["volume", "rm", "-f", name.slice(4)]);
});

describe.skipIf(!available)(
	"databases run for real in Docker (skipped: Docker engine not reachable)",
	() => {
		for (const engine of Object.keys(databaseCatalog) as Array<keyof typeof databaseCatalog>) {
			it(`${engine} starts as its own uid on a fresh volume, becomes healthy and answers a query`, {
				timeout: 300_000,
			}, () => {
				const info = databaseCatalog[engine];
				const { spec } = buildDatabaseSpec({
					engine,
					version: info.defaultVersion,
					nodeId: "nod_1",
					databaseName: "appdb",
					username: "appuser",
					volumeGiB: 1,
					memoryMiB: 1024,
				});
				const parsed = ServiceSpecSchema.parse(spec);
				if (parsed.source.type !== "image") throw new Error("expected an image source");
				const name = `${RUN}-${engine}`;
				const volume = `${name}-data`;
				created.push(name, `vol:${volume}`);
				const uid = `${parsed.security.runAsUser}:${parsed.security.runAsGroup}`;

				expect(docker(["pull", "--quiet", parsed.source.image], 280_000).status).toBe(0);
				expect(docker(["volume", "create", volume]).status).toBe(0);
				// The runtimes chown a newly created volume to runAsUser:runAsGroup; do the same here.
				expect(
					docker([
						"run",
						"--rm",
						"-u",
						"0",
						"-v",
						`${volume}:/mnt`,
						"busybox:1.37",
						"chown",
						"-R",
						uid,
						"/mnt",
					]).status,
				).toBe(0);

				const args = [
					"run",
					"-d",
					"--name",
					name,
					"--user",
					uid,
					"--cap-drop",
					"ALL",
					"--security-opt",
					"no-new-privileges",
					"--memory",
					`${parsed.resources.memoryMiB}m`,
					"-v",
					`${volume}:${parsed.volumes[0]?.mountPath}`,
				];
				for (const [k, v] of Object.entries(parsed.env)) args.push("-e", `${k}=${v}`);
				for (const ref of parsed.secretEnv) args.push("-e", `${ref.name}=${PASSWORD}`);
				const command = parsed.command ?? [];
				if (command.length > 0) args.push("--entrypoint", command[0] ?? "");
				args.push(parsed.source.image, ...command.slice(1), ...(parsed.args ?? []));
				const started = docker(args);
				expect(started.status, started.stderr).toBe(0);

				const health = parsed.health;
				if (health?.type !== "cmd") throw new Error("expected a cmd health check");
				let healthy = false;
				const deadline = Date.now() + 120_000;
				while (Date.now() < deadline && !healthy) {
					healthy = docker(["exec", name, ...health.command], 20_000).status === 0;
					if (!healthy) spawnSync("sleep", ["2"]);
				}
				const logs = docker(["logs", "--tail", "15", name]);
				expect(healthy, `${logs.stdout}${logs.stderr}`).toBe(true);

				const result = docker(
					["exec", name, ...(queries[engine]?.("appuser", "appdb") ?? [])],
					30_000,
				);
				expect(result.stdout.trim(), result.stderr).toBe("42");
			});
		}
	},
);
