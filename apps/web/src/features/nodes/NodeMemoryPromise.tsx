import { useQuery } from "@tanstack/react-query";
import { useTRPC } from "@/lib/trpc";
import { capacityNote } from "./capacity-model";

const TONE_BORDER = {
	neutral: "border-border",
	warn: "border-warn",
	danger: "border-danger",
} as const;

/** How much memory this server's services are promised, with a plain warning when it is more than the server has. */
export function NodeMemoryPromise({ nodeId }: { nodeId: string }) {
	const trpc = useTRPC();
	const capacity = useQuery({
		...trpc.metrics.node.capacity.queryOptions(),
		refetchInterval: 30_000,
	});
	const mine = capacity.data?.items.find((i) => i.nodeId === nodeId);
	const note = mine ? capacityNote(mine) : null;
	if (!note) return null;
	return (
		<section
			aria-label="Memory promised to services"
			role={note.tone === "danger" ? "alert" : undefined}
			className={`flex flex-col gap-1 border-l-2 pl-3 ${TONE_BORDER[note.tone]}`}
		>
			<h2 className="text-[15px] font-medium tracking-tight text-fg">
				Memory promised to services
			</h2>
			<p className="num text-[13px] text-fg">{note.headline}</p>
			{note.detail ? <p className="text-[13px] text-muted">{note.detail}</p> : null}
		</section>
	);
}
