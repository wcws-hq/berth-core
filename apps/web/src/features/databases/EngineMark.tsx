import { cn } from "@/lib/cn";
import type { EngineId } from "./database-model";

const MONOGRAM: Record<EngineId, string> = {
	postgres: "Pg",
	mysql: "My",
	mariadb: "Ma",
	mongo: "Mo",
	redis: "Re",
};

const SIZE = {
	sm: "size-7 rounded-md text-[11px]",
	md: "size-10 rounded-lg text-[13px]",
} as const;

/**
 * A small fixed-size mark for a database engine: two letters on a quiet tile. Every engine gets the same box,
 * so a list of databases lines up and an app is never mistaken for one.
 */
export function EngineMark({
	engine,
	size = "md",
	className,
}: {
	engine: EngineId;
	size?: keyof typeof SIZE;
	className?: string;
}) {
	return (
		<span
			aria-hidden
			data-engine={engine}
			className={cn(
				"grid shrink-0 place-items-center border border-line-strong bg-surface-2 font-semibold tracking-tight text-accent",
				SIZE[size],
				className,
			)}
		>
			{MONOGRAM[engine]}
		</span>
	);
}
