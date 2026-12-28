import { parseArgs } from "node:util";
import { auditVerify } from "./commands/audit-verify";
import { doctor } from "./commands/doctor";
import { enrollTokenCommand } from "./commands/enroll-token";
import {
	enrollLocalCommand,
	localNodeStatusCommand,
	removeLocalNodeCommand,
} from "./commands/local-node";
import { reset2fa } from "./commands/reset-2fa";
import { resetPassword } from "./commands/reset-password";
import { rotateKeys } from "./commands/rotate-keys";
import { setupToken } from "./commands/setup-token";
import { CliError, readSettings } from "./context";
import type { CliEnv, Io } from "./io";

const USAGE = `wcws: Berth admin CLI

Usage: wcws <command>

Commands:
  doctor         check database, keyring, key file permissions and ports
  setup-token    print the first-run setup URL (creates the one-time token if needed)
  audit-verify   verify the audit log hash chain
  rotate-keys    rotate the master key and re-encrypt every secret column
  enroll-token   create a join token for a new node: --name <label> --runtime docker|kubernetes [--org <slug>]
  enroll-local   single-server installs: join token for this machine's own node, for a script to capture: --name <node name> [--org <slug>]
  local-node-status   one line, "<state> <services>", for this machine's own node: --name <node name> [--org <slug>]
  remove-local-node   delete (with --yes: revoke, when services remain) this machine's own node: --name <node name> [--org <slug>] [--yes]
  reset-password print a one-time link (30 minutes) to set a new password for an account: --email <address>
  reset-2fa      turn off two-factor authentication for an account: --email <address> --yes

Environment: WCWS_DATA_DIR, DATABASE_URL, WCWS_BASE_URL, WCWS_PORT, WCWS_GATEWAY_URL, WCWS_SECRET_KEY
`;

const COMMANDS = [
	"doctor",
	"setup-token",
	"audit-verify",
	"rotate-keys",
	"enroll-token",
	"enroll-local",
	"local-node-status",
	"remove-local-node",
	"reset-password",
	"reset-2fa",
] as const;
type Command = (typeof COMMANDS)[number];

function isCommand(value: string): value is Command {
	return (COMMANDS as readonly string[]).includes(value);
}

const OPTIONS = {
	help: { type: "boolean", short: "h" },
	name: { type: "string" },
	runtime: { type: "string" },
	org: { type: "string" },
	email: { type: "string" },
	yes: { type: "boolean" },
} as const;

/** Parse argv (without node and script) and run the command. Returns the process exit code. */
export async function run(argv: string[], io: Io, env: CliEnv): Promise<number> {
	let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
	try {
		parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
	} catch (e) {
		io.err(e instanceof Error ? e.message : "invalid arguments");
		io.err(USAGE);
		return 2;
	}
	const [command, ...rest] = parsed.positionals;
	if (parsed.values.help || !command) {
		io.out(USAGE);
		return command || parsed.values.help ? 0 : 2;
	}
	if (!isCommand(command) || rest.length > 0) {
		io.err(rest.length > 0 ? `unexpected argument: ${rest[0]}` : `unknown command: ${command}`);
		io.err(USAGE);
		return 2;
	}
	const settings = readSettings(env);
	try {
		switch (command) {
			case "doctor":
				return await doctor(settings, io);
			case "setup-token":
				return await setupToken(settings, io);
			case "reset-password":
				return await resetPassword(settings, io, parsed.values);
			case "reset-2fa":
				return await reset2fa(settings, io, parsed.values);
			case "audit-verify":
				return await auditVerify(settings, io);
			case "rotate-keys":
				return await rotateKeys(settings, io);
			case "enroll-token":
				return await enrollTokenCommand(settings, io, parsed.values);
			case "enroll-local":
				return await enrollLocalCommand(settings, io, parsed.values, io.stdoutIsTty === true);
			case "local-node-status":
				return await localNodeStatusCommand(settings, io, parsed.values);
			case "remove-local-node":
				return await removeLocalNodeCommand(settings, io, parsed.values);
		}
	} catch (e) {
		io.err(
			e instanceof CliError
				? e.message
				: `${command} failed: ${e instanceof Error ? e.message : String(e)}`,
		);
		return 1;
	}
}
