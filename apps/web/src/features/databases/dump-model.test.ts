import { DUMP_MAX_BYTES } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { acceptsDump, dumpCommands, dumpFileProblem } from "./dump-model";

const target = {
	scriptUrl: "https://berth.example.com/api/database-dumps/upload.sh",
	uploadUrl: "https://berth.example.com/api/database-dumps/dmp_1",
	token: "tok_abc",
};
const PIPE =
	" | BERTH_UPLOAD_TOKEN=tok_abc sh berth-upload.sh https://berth.example.com/api/database-dumps/dmp_1";
const SQL_FLAGS = "--single-transaction --routines --triggers --events --hex-blob --no-tablespaces";

describe("dump model", () => {
	it("offers a dump file for every engine but Redis", () => {
		const engines = ["postgres", "mysql", "mariadb", "mongo", "redis"] as const;
		expect(engines.filter(acceptsDump)).toEqual(["postgres", "mysql", "mariadb", "mongo"]);
	});

	it("refuses an empty file and one over the size limit before anything is created", () => {
		expect(dumpFileProblem({ size: 0 })).toMatch(/empty/);
		expect(dumpFileProblem({ size: DUMP_MAX_BYTES })).toBeNull();
		expect(dumpFileProblem({ size: DUMP_MAX_BYTES + 1 })).toMatch(/larger than 8 GiB/);
	});

	it("fetches the script from the server that answers the upload", () => {
		expect(dumpCommands("postgres", target).fetch).toBe(
			"curl -fsSL https://berth.example.com/api/database-dumps/upload.sh -o berth-upload.sh",
		);
	});

	it("builds the PostgreSQL commands", () => {
		expect(dumpCommands("postgres", target).variants).toEqual([
			{
				label: "Connection",
				command: `pg_dump --format=custom --no-owner --no-privileges "postgresql://USER:PASSWORD@HOST:5432/DATABASE"${PIPE}`,
			},
			{
				label: "Docker container",
				command: `docker exec CONTAINER pg_dump --format=custom --no-owner --no-privileges -U USER DATABASE${PIPE}`,
			},
		]);
	});

	it.each([
		["mysql", "mysqldump"],
		["mariadb", "mariadb-dump"],
	] as const)("builds the %s commands with %s, compressed on the way", (engine, tool) => {
		expect(dumpCommands(engine, target).variants.map((v) => v.command)).toEqual([
			`${tool} ${SQL_FLAGS} -h HOST -u USER -p DATABASE | gzip${PIPE}`,
			`docker exec -e MYSQL_PWD=PASSWORD CONTAINER ${tool} ${SQL_FLAGS} -u USER DATABASE | gzip${PIPE}`,
		]);
	});

	it("builds the MongoDB commands", () => {
		expect(dumpCommands("mongo", target).variants.map((v) => v.command)).toEqual([
			`mongodump --uri="mongodb://USER:PASSWORD@HOST:27017/DATABASE" --archive --gzip${PIPE}`,
			`docker exec CONTAINER mongodump --username USER --password PASSWORD --authenticationDatabase admin --db DATABASE --archive --gzip${PIPE}`,
		]);
	});
});
