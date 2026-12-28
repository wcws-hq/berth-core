#!/usr/bin/env node
import { run } from "./cli";

async function main(): Promise<void> {
	const code = await run(
		process.argv.slice(2),
		{
			out: (l) => console.log(l),
			err: (l) => console.error(l),
			stdoutIsTty: process.stdout.isTTY === true,
		},
		process.env,
	);
	process.exit(code);
}

void main();
