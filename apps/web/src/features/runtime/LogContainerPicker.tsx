import type { WorkloadContainer } from "@wcws/shared";
import { Badge } from "@/ui/badge";
import { Field } from "@/ui/field";
import { Select } from "@/ui/select";

export const ALL_CONTAINERS = "all";

const stateTone = (state: string) =>
	state === "running"
		? "success"
		: state === "restarting" || state === "paused"
			? "warn"
			: state === "exited" || state === "dead"
				? "danger"
				: "neutral";

const GROUP_NOTE: Record<WorkloadContainer["group"], string> = {
	current: "",
	canary: "canary",
	previous: "previous",
};

/** `web-1 (3f2a9c1d4b7e)`: the name and the short id the way `docker ps` prints them. */
const containerLabel = (c: WorkloadContainer): string => `${c.name} (${c.id.slice(0, 12)})`;

/**
 * Which container's output to read: every replica merged (the default), or one container by name, short id,
 * state and uptime. The previous container of the service is listed too, so a crash that was replaced by a
 * deploy can still be read. An agent too old to list containers leaves only the merged view.
 */
export function LogContainerPicker({
	containers,
	value,
	onValueChange,
	loading,
}: {
	containers: readonly WorkloadContainer[];
	value: string;
	onValueChange: (value: string) => void;
	loading: boolean;
}) {
	return (
		<Field label="Select a container to view logs" hideLabel className="w-full sm:w-80">
			<Select
				size="sm"
				value={value}
				disabled={loading}
				onValueChange={onValueChange}
				options={[
					{
						value: ALL_CONTAINERS,
						label: containers.length > 1 ? "All containers, merged" : "All containers",
					},
					...containers.map((c) => ({
						value: c.id,
						label: containerLabel(c),
						hint: (
							<span className="flex items-center gap-1.5">
								{GROUP_NOTE[c.group] ? <Badge size="sm">{GROUP_NOTE[c.group]}</Badge> : null}
								<Badge tone={stateTone(c.state)} size="sm">
									{c.state}
								</Badge>
								<span className="text-faint">{c.status}</span>
							</span>
						),
					})),
				]}
			/>
		</Field>
	);
}
