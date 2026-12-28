import { Wordmark } from "@/ui/wordmark";
import { Controls } from "./sections/Controls";
import { Data } from "./sections/Data";
import { Feedback } from "./sections/Feedback";
import { Foundations } from "./sections/Foundations";
import { Motion } from "./sections/Motion";
import { Overlays } from "./sections/Overlays";
import { Pipeline } from "./sections/Pipeline";

const TOC = [
	["foundations", "Foundations"],
	["controls", "Controls"],
	["feedback", "Feedback and states"],
	["overlays", "Overlays"],
	["data", "Data display"],
	["pipeline", "Deploy timeline"],
	["motion", "Motion"],
] as const;

/** Development-only gallery (route `/_design`, absent from production builds). */
export function DesignPage() {
	return (
		<div className="min-h-[100dvh] bg-bg">
			<div className="mx-auto grid max-w-[1400px] grid-cols-[minmax(0,1fr)] gap-x-12 px-4 py-8 sm:px-8 lg:grid-cols-[13rem_minmax(0,1fr)]">
				<aside className="min-w-0 lg:sticky lg:top-8 lg:self-start">
					<Wordmark />
					<p className="eyebrow mt-6 mb-2">Design system</p>
					<nav aria-label="Sections" className="flex gap-1 overflow-x-auto lg:flex-col lg:gap-0.5">
						{TOC.map(([id, label]) => (
							<a
								key={id}
								href={`#${id}`}
								className="shrink-0 rounded-md px-2 py-1.5 text-[13px] text-muted transition-colors hover:bg-white/[0.05] hover:text-fg focus-ring"
							>
								{label}
							</a>
						))}
					</nav>
				</aside>
				<main className="min-w-0 pt-6 lg:pt-0">
					<Foundations />
					<Controls />
					<Feedback />
					<Overlays />
					<Data />
					<Pipeline />
					<Motion />
				</main>
			</div>
		</div>
	);
}
