import type { DatabaseEngine } from "@wcws/shared";
import { databaseCatalog } from "@wcws/templates";
import { describe, expect, it } from "vitest";
import {
	engineShell,
	needsRedeployAfterPasswordChange,
	passwordChangeCommand,
} from "./engine-commands";

const ENGINES: DatabaseEngine[] = ["postgres", "mysql", "mariadb", "mongo", "redis"];

describe("engine shell commands", () => {
	it("starts each engine's own client through sh, with credentials read from the container environment", () => {
		expect(engineShell("postgres")).toEqual({
			label: "psql",
			command: [
				"sh",
				"-c",
				'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
			],
		});
		expect(engineShell("mysql").command[2]).toBe(
			'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -h 127.0.0.1 -u "$MYSQL_USER" "$MYSQL_DATABASE"',
		);
		expect(engineShell("mariadb").command[2]).toBe(
			'MYSQL_PWD="$MARIADB_PASSWORD" exec mariadb -h 127.0.0.1 -u "$MARIADB_USER" "$MARIADB_DATABASE"',
		);
		expect(engineShell("redis").command[2]).toBe('REDISCLI_AUTH="$REDIS_PASSWORD" exec redis-cli');
	});

	it("logs in to mongosh from process.env and keeps the prompt open with --shell", () => {
		const script = engineShell("mongo").command[2] ?? "";
		expect(script).toContain("--shell");
		expect(script).toContain("--eval");
		expect(script).toContain("process.env.MONGO_INITDB_ROOT_USERNAME");
		expect(script).toContain("process.env.MONGO_INITDB_ROOT_PASSWORD");
		expect(script).toContain('"127.0.0.1/$MONGO_INITDB_DATABASE"');
	});

	it("reads only variables the catalog's engine images and specs define", () => {
		const names: Record<DatabaseEngine, string[]> = {
			postgres: ["POSTGRES_USER", "POSTGRES_DB", "POSTGRES_PASSWORD"],
			mysql: ["MYSQL_USER", "MYSQL_DATABASE", "MYSQL_PASSWORD"],
			mariadb: ["MARIADB_USER", "MARIADB_DATABASE", "MARIADB_PASSWORD"],
			mongo: ["MONGO_INITDB_ROOT_USERNAME", "MONGO_INITDB_ROOT_PASSWORD", "MONGO_INITDB_DATABASE"],
			redis: ["REDIS_PASSWORD"],
		};
		for (const engine of ENGINES) {
			const script = engineShell(engine).command.join(" ");
			for (const name of names[engine]) expect(script).toContain(name);
			// Each engine has a catalog entry; the shell is meant for the engines the catalog creates.
			expect(databaseCatalog[engine].versions.length).toBeGreaterThan(0);
		}
	});

	it("never puts a value in the command line, only $NAME references", () => {
		for (const engine of ENGINES) {
			for (const command of [engineShell(engine).command, passwordChangeCommand(engine)]) {
				expect(command[0]).toBe("sh");
				expect(command.join(" ")).not.toMatch(/[A-Za-z0-9]{32}/);
				expect(command.join(" ")).not.toMatch(/-p\S/);
				expect(command.join(" ")).not.toMatch(/--password|-a /);
			}
		}
	});
});

describe("password change commands", () => {
	it("uses psql's \\getenv for postgres, which needs psql 15 and the catalog starts at 15", () => {
		const script = passwordChangeCommand("postgres")[2] ?? "";
		expect(script).toContain("\\getenv new_password NEW_PASSWORD");
		expect(script).toContain(`ALTER USER :"new_user" PASSWORD :'new_password';`);
		expect(script).toContain("<<'SQL'");
		expect(
			Math.min(...databaseCatalog.postgres.versions.map((v) => Number(v.version))),
		).toBeGreaterThanOrEqual(15);
	});

	it("changes the app user and both root accounts in a single ALTER USER for mysql and mariadb", () => {
		for (const [engine, userVar, client] of [
			["mysql", "MYSQL_USER", "mysql"],
			["mariadb", "MARIADB_USER", "mariadb"],
		] as const) {
			const script = passwordChangeCommand(engine)[2] ?? "";
			expect(script.match(/ALTER USER/g)).toHaveLength(1);
			expect(script).toContain(`'$${userVar}'@'%' IDENTIFIED BY '$NEW_PASSWORD'`);
			expect(script).toContain("'root'@'localhost' IDENTIFIED BY '$NEW_ROOT_PASSWORD'");
			expect(script).toContain("'root'@'%' IDENTIFIED BY '$NEW_ROOT_PASSWORD'");
			expect(script).toContain(`MYSQL_PWD="$OLD_ROOT_PASSWORD" exec ${client}`);
		}
	});

	it("logs in to mongo with the stored password and changes it on the admin database", () => {
		const script = passwordChangeCommand("mongo")[2] ?? "";
		expect(script).toContain("process.env.OLD_PASSWORD");
		expect(script).toContain('db.getSiblingDB("admin")');
		expect(script).toContain("changeUserPassword(user, process.env.NEW_PASSWORD)");
	});

	it("sets requirepass for redis through stdin and checks the reply, since redis-cli exits 0 on errors", () => {
		const script = passwordChangeCommand("redis")[2] ?? "";
		expect(script).toContain(`printf 'CONFIG SET requirepass "%s"\\n' "$NEW_PASSWORD"`);
		expect(script).toContain('REDISCLI_AUTH="$OLD_PASSWORD" redis-cli');
		expect(script).toContain('[ "$out" = OK ]');
	});

	it("redeploys every engine whose container keeps the password in its environment, and not postgres", () => {
		expect(ENGINES.filter(needsRedeployAfterPasswordChange)).toEqual([
			"mysql",
			"mariadb",
			"mongo",
			"redis",
		]);
	});
});
