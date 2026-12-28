import { runCli } from "./cli";

const code = await runCli(process.argv.slice(2));
process.exitCode = code;
// Engine clients can leave sockets open; they must not keep a stopped agent alive.
setTimeout(() => process.exit(code), 5_000).unref();
