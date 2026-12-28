import { EXEC_ARG_MAX, EXEC_ARGV_MAX } from "@wcws/shared";
import { z } from "zod";

/** Longest shell command a schedule may carry. */
const MAX_SHELL_COMMAND = 4096;

/**
 * What a user may enter: a shell command line, or an argument vector that is run as is. Exactly one of the two.
 * Both end up as `workload.exec` argv and run INSIDE the workload's container; nothing is ever run on the node
 * or the control plane host.
 */
export const CommandFields = {
	command: z.string().trim().min(1).max(MAX_SHELL_COMMAND).optional(),
	argv: z
		.array(z.string().max(EXEC_ARG_MAX))
		.min(1)
		.max(EXEC_ARGV_MAX)
		.refine((argv) => (argv[0] ?? "") !== "", "The first element is the program to run.")
		.optional(),
};

export function exactlyOneCommand(value: {
	command?: string | undefined;
	argv?: string[] | undefined;
}): boolean {
	return (value.command === undefined) !== (value.argv === undefined);
}

export const COMMAND_MESSAGE = "Give either a command or an argument list, not both.";

/** The argv a stored schedule runs. A shell command is interpreted by `/bin/sh` inside the workload. */
export function commandArgv(row: {
	commandText: string | null;
	commandArgv: string[] | null;
}): string[] {
	if (row.commandText !== null) return ["/bin/sh", "-c", row.commandText];
	return row.commandArgv ?? [];
}
