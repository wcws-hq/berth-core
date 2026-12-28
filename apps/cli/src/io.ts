/** Output seam so commands are testable; main.ts binds it to the process streams. */
export type Io = {
	out(line: string): void;
	err(line: string): void;
	/** True when `out` is a terminal. Commands that print a secret refuse to do it there. Absent counts as not a terminal. */
	stdoutIsTty?: boolean;
};

export type CliEnv = Record<string, string | undefined>;
