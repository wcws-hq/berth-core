declare module "pino-roll" {
	import type { Writable } from "node:stream";

	type RollOptions = {
		file: string;
		extension?: string;
		frequency?: "daily" | "hourly" | number;
		size?: string | number;
		mkdir?: boolean;
		limit?: { count?: number };
	};

	export default function pinoRoll(options: RollOptions): Promise<Writable>;
}
