import { z } from "zod";
import { PageInput } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import { DumpCreateInput, dumpCreate, dumpDelete, dumpStatus } from "./dump-service";
import { describeExternalAccess, ExternalAccessInput, setExternalAccess } from "./external-access";
import {
	ImportDumpStartInput,
	ImportListInput,
	ImportProbeInput,
	ImportStartInput,
	ImportStatusInput,
	importCancel,
	importDumpStart,
	importList,
	importProbe,
	importStart,
	importStatus,
} from "./import-service";
import { linkedApps } from "./linked-apps";
import { rotatePassword } from "./password";
import {
	catalog,
	createDatabase,
	DatabaseCreateInput,
	DatabaseDeleteInput,
	deleteDatabase,
	describeConnection,
	listDatabases,
	revealConnection,
} from "./service";

const Id = z.object({ id: z.string().min(1).max(64) });

export const databaseRouter = router({
	/** Engines and the versions that can be created. */
	catalog: orgProcedure("service", "read").query(() => catalog()),

	list: orgProcedure("service", "read")
		.input(
			PageInput.extend({
				environmentId: z.string().min(1).max(64).optional(),
				projectId: z.string().min(1).max(64).optional(),
			}),
		)
		.query(({ ctx, input }) => listDatabases(ctx, input)),

	/**
	 * Generates the credentials (stored as secrets of the environment), creates the service through
	 * the normal creation path and queues its deployment. The response never contains a password.
	 */
	create: orgProcedure("service", "create")
		.meta({ rateLimit: { name: "database.create", max: 60, windowSec: 60 } })
		.input(DatabaseCreateInput)
		.mutation(({ ctx, input }) => createDatabase(ctx, input)),

	/**
	 * Host, port, user, database and a connection string whose password is masked. `external` is set only while the
	 * database port is published on the server, with the server's address and the same masked string.
	 */
	connection: orgProcedure("service", "read")
		.input(Id)
		.query(async ({ ctx, input }) => {
			const { connection } = await describeConnection(ctx, input.id, null);
			const access = await describeExternalAccess(ctx, input.id);
			return {
				...connection,
				external:
					access.enabled && access.port !== null && access.connectionString !== null
						? {
								host: access.host,
								port: access.port,
								connectionString: access.connectionString,
							}
						: null,
			};
		}),

	/** The only call that returns the password. Needs `secret:reveal` and is audited. */
	revealConnection: orgProcedure("secret", "reveal")
		.meta({ rateLimit: { name: "database.reveal", max: 30, windowSec: 60 } })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const revealed = await revealConnection(ctx, input.id);
			const access = await describeExternalAccess(ctx, input.id, revealed.password);
			return { ...revealed, externalConnectionString: access.connectionString };
		}),

	/**
	 * Changes the password inside the running database, then in the secret store. Needs `secret:update` and
	 * `service:update`. The response names the secrets that changed, never a value.
	 */
	rotatePassword: orgProcedure("secret", "update")
		.meta({ rateLimit: { name: "database.rotatePassword", max: 10, windowSec: 60 } })
		.input(Id)
		.mutation(({ ctx, input }) => rotatePassword(ctx, input.id)),

	/** Apps of the same environment with a database link to this database. */
	linkedApps: orgProcedure("service", "read")
		.input(Id)
		.query(({ ctx, input }) => linkedApps(ctx, input.id)),

	/**
	 * Whether the database port is published on the server, which address and port, a free port to suggest, and
	 * whether turning it on is possible (with the reason when it is not).
	 */
	externalAccess: orgProcedure("service", "read")
		.input(Id)
		.query(({ ctx, input }) => describeExternalAccess(ctx, input.id)),

	/** Turns external access on or off. Off by default. Needs `service:update`; the policy decides the rest. */
	setExternalAccess: orgProcedure("service", "update")
		.meta({ rateLimit: { name: "database.externalAccess", max: 20, windowSec: 60 } })
		.input(ExternalAccessInput)
		.mutation(({ ctx, input }) => setExternalAccess(ctx, input)),

	/**
	 * The wizard's "Test connection": finds out what the source is (engine, version, size, object count) by running a
	 * short job on the target's node, and whether it can be imported into this database. Needs `database:import` and
	 * `service:update`. Reads nothing into Berth; the source password is not stored.
	 */
	importProbe: orgProcedure("database", "import")
		.meta({ rateLimit: { name: "database.importProbe", max: 20, windowSec: 60 } })
		.input(ImportProbeInput)
		.mutation(({ ctx, input }) => importProbe(ctx, input)),

	/**
	 * Starts copying a source database into this one, in the background. Needs `database:import` and `service:update`.
	 * Emptying the target first needs its database name typed as `confirmDatabaseName`. One import per database runs
	 * at a time. The source password is held in memory for the run only.
	 */
	importStart: orgProcedure("database", "import")
		.meta({ rateLimit: { name: "database.importStart", max: 5, windowSec: 60 } })
		.input(ImportStartInput)
		.mutation(({ ctx, input }) => importStart(ctx, input)),

	/** One import: state, the safety backup, the verification result and the log after `afterLogId`. */
	importStatus: orgProcedure("database", "import")
		.input(ImportStatusInput)
		.query(({ ctx, input }) => importStatus(ctx, input)),

	/** Stops a running import. Needs `database:import` and `service:update`. */
	importCancel: orgProcedure("database", "import")
		.meta({ rateLimit: { name: "database.importCancel", max: 20, windowSec: 60 } })
		.input(Id)
		.mutation(({ ctx, input }) => importCancel(ctx, input)),

	/** The latest imports into one database, newest first. */
	importList: orgProcedure("database", "import")
		.input(ImportListInput)
		.query(({ ctx, input }) => importList(ctx, input)),

	/** The dump file uploaded for this database, with how much of it has arrived so far, or null when there is none. */
	importDump: orgProcedure("database", "import")
		.input(Id)
		.query(({ ctx, input }) => dumpStatus(ctx, input)),

	/**
	 * Opens an upload for a dump file of this database and returns its token, once: the browser and the upload script
	 * send the file in parts to `uploadUrl` with it. A dump the database already had is replaced. Needs
	 * `database:import` and `service:update`.
	 */
	importDumpCreate: orgProcedure("database", "import")
		.meta({ rateLimit: { name: "database.importDumpCreate", max: 20, windowSec: 60 } })
		.input(DumpCreateInput)
		.mutation(({ ctx, input }) => dumpCreate(ctx, input)),

	/** Discards the dump file of this database, complete or not. Needs `database:import` and `service:update`. */
	importDumpDelete: orgProcedure("database", "import")
		.meta({ rateLimit: { name: "database.importDumpDelete", max: 20, windowSec: 60 } })
		.input(Id)
		.mutation(({ ctx, input }) => dumpDelete(ctx, input)),

	/**
	 * Starts loading the complete dump file of this database into it, in the background. The node fetches the file and
	 * proves it readable before anything in the target is changed. Same options, permissions and one-at-a-time rule as
	 * `importStart`.
	 */
	importDumpStart: orgProcedure("database", "import")
		.meta({ rateLimit: { name: "database.importDumpStart", max: 5, windowSec: 60 } })
		.input(ImportDumpStartInput)
		.mutation(({ ctx, input }) => importDumpStart(ctx, input)),

	delete: orgProcedure("service", "delete")
		.input(DatabaseDeleteInput)
		.mutation(({ ctx, input }) => deleteDatabase(ctx, input)),
});
