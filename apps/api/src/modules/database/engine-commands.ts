import type { DatabaseEngine } from "@wcws/shared";

/**
 * Commands run inside a database container. Every credential is read from an environment variable inside the
 * container (the container's own environment, or the exec environment for a password change). A command line holds
 * variable names only, never a value, so `ps`, the audit log and the node's logs cannot show a password.
 */

/** Variable names the password change reads from the exec environment. */
export const NEW_PASSWORD_ENV = "NEW_PASSWORD";
export const OLD_PASSWORD_ENV = "OLD_PASSWORD";
export const NEW_ROOT_PASSWORD_ENV = "NEW_ROOT_PASSWORD";
export const OLD_ROOT_PASSWORD_ENV = "OLD_ROOT_PASSWORD";

export type EngineShell = {
	/** What the browser shows as the shell name. */
	label: string;
	command: string[];
};

const sh = (script: string): string[] => ["sh", "-c", script];

/**
 * The engine's own shell, logged in as the database user. `mongosh --shell --eval` runs the script and then keeps the
 * interactive prompt open; the login reads the container's variables through `process.env`.
 */
export function engineShell(engine: DatabaseEngine): EngineShell {
	switch (engine) {
		case "postgres":
			return {
				label: "psql",
				command: sh(
					'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
				),
			};
		case "mysql":
			return {
				label: "mysql",
				command: sh(
					'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -h 127.0.0.1 -u "$MYSQL_USER" "$MYSQL_DATABASE"',
				),
			};
		case "mariadb":
			return {
				label: "mariadb",
				command: sh(
					'MYSQL_PWD="$MARIADB_PASSWORD" exec mariadb -h 127.0.0.1 -u "$MARIADB_USER" "$MARIADB_DATABASE"',
				),
			};
		case "mongo":
			return {
				label: "mongosh",
				command: sh(
					`exec mongosh --quiet --shell --eval 'db.getSiblingDB("admin").auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD)' "127.0.0.1/$MONGO_INITDB_DATABASE"`,
				),
			};
		case "redis":
			return {
				label: "redis-cli",
				command: sh('REDISCLI_AUTH="$REDIS_PASSWORD" exec redis-cli'),
			};
	}
}

/**
 * Changes the password inside the running database. The new value arrives as `NEW_PASSWORD` (and `NEW_ROOT_PASSWORD`),
 * the value currently stored as `OLD_PASSWORD` (and `OLD_ROOT_PASSWORD`), all through the exec environment, so the
 * change works even when the container still carries an older value in its own environment.
 *
 * - postgres: `\getenv` needs psql 15, and Berth ships 15 to 18. The container's local connections are trusted, so
 *   no old password is needed.
 * - mysql and mariadb: one `ALTER USER` statement for the app user and root, which the server applies as a whole or
 *   not at all.
 * - mongo: `changeUserPassword` on the admin database, logged in with the stored password.
 * - redis: `CONFIG SET requirepass`. The reply is checked, because redis-cli exits 0 on an error reply.
 */
export function passwordChangeCommand(engine: DatabaseEngine): string[] {
	switch (engine) {
		case "postgres":
			return sh(
				[
					'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<\'SQL\'',
					`\\getenv new_user POSTGRES_USER`,
					`\\getenv new_password ${NEW_PASSWORD_ENV}`,
					`ALTER USER :"new_user" PASSWORD :'new_password';`,
					"SQL",
				].join("\n"),
			);
		case "mysql":
			return sh(sqlChange("mysql", "MYSQL_USER"));
		case "mariadb":
			return sh(sqlChange("mariadb", "MARIADB_USER"));
		case "mongo":
			return sh(
				`exec mongosh --quiet --host 127.0.0.1 --eval 'const admin = db.getSiblingDB("admin"); const user = process.env.MONGO_INITDB_ROOT_USERNAME; admin.auth(user, process.env.${OLD_PASSWORD_ENV}); admin.changeUserPassword(user, process.env.${NEW_PASSWORD_ENV})'`,
			);
		case "redis":
			return sh(
				[
					`out=$(printf 'CONFIG SET requirepass "%s"\\n' "$${NEW_PASSWORD_ENV}" | REDISCLI_AUTH="$${OLD_PASSWORD_ENV}" redis-cli) || exit 1`,
					'[ "$out" = OK ] || { printf \'The server answered: %s\\n\' "$out" >&2; exit 1; }',
				].join("\n"),
			);
	}
}

function sqlChange(client: "mysql" | "mariadb", userVar: string): string {
	return [
		`MYSQL_PWD="$${OLD_ROOT_PASSWORD_ENV}" exec ${client} -h 127.0.0.1 -u root <<SQL`,
		`ALTER USER IF EXISTS '$${userVar}'@'%' IDENTIFIED BY '$${NEW_PASSWORD_ENV}', 'root'@'localhost' IDENTIFIED BY '$${NEW_ROOT_PASSWORD_ENV}', 'root'@'%' IDENTIFIED BY '$${NEW_ROOT_PASSWORD_ENV}';`,
		"SQL",
	].join("\n");
}

/** Engines whose container keeps the password in its environment for the engine shell, health check or start command. */
export function needsRedeployAfterPasswordChange(engine: DatabaseEngine): boolean {
	return engine !== "postgres";
}
