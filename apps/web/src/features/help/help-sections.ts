import { Compass, type Icon, RocketLaunch, Wrench } from "@phosphor-icons/react";
import type { SectionTone } from "@/ui/section-map";
import type { HelpSectionId } from "./guide-library";

export interface HelpSectionMeta {
	id: HelpSectionId;
	title: string;
	/** One line under the title, on tiles and section pages. */
	description: string;
	icon: Icon;
	tone: SectionTone;
}

/** The three folders of guides, in reading order. */
export const HELP_SECTIONS: readonly HelpSectionMeta[] = [
	{
		id: "getting-started",
		title: "Getting started",
		description:
			"Install, sign in, connect a server and put your first app online. Start here if everything is new.",
		icon: Compass,
		tone: "overview",
	},
	{
		id: "apps",
		title: "Apps",
		description:
			"Deploy from an image, Git or a zip file, then add domains, variables, databases, backups and safe rollouts.",
		icon: RocketLaunch,
		tone: "configuration",
	},
	{
		id: "operate",
		title: "Operate",
		description:
			"Servers, people, alerts, monitoring, updates and the checks that keep the platform healthy.",
		icon: Wrench,
		tone: "release",
	},
];

export const helpSection = (id: HelpSectionId): HelpSectionMeta =>
	HELP_SECTIONS.find((s) => s.id === id) as HelpSectionMeta;
