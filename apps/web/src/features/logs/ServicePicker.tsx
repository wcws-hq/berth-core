import { CaretUpDown, Check, MagnifyingGlass } from "@phosphor-icons/react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { type KeyboardEvent, useId, useMemo, useState } from "react";
import type { ServiceItem } from "@/features/services/service-groups";
import { cn } from "@/lib/cn";
import { StatusDot } from "@/ui/status-dot";
import { filterPickerServices, groupForPicker, stateOfService } from "./logs-model";

const kindLabel = (s: ServiceItem): string =>
	s.kind === "database" ? (s.engine ?? "Database") : "App";

/**
 * Choose one service from every service of the organization, grouped under its project and environment, with a
 * dot for its state and a search over all of that. The caller owns the choice (the Logs page keeps it in the URL).
 */
export function ServicePicker({
	items,
	value,
	onValueChange,
}: {
	items: readonly ServiceItem[];
	value: string | null;
	onValueChange: (id: string) => void;
}) {
	const listId = useId();
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const groups = useMemo(() => groupForPicker(filterPickerServices(items, query)), [items, query]);
	const flat = useMemo(() => groups.flatMap((g) => g.services), [groups]);
	const position = useMemo(() => new Map(flat.map((s, i) => [s.id, i])), [flat]);
	const selected = items.find((s) => s.id === value);
	const activeIndex = Math.min(active, Math.max(flat.length - 1, 0));
	const optionId = (id: string) => `${listId}-opt-${id}`;

	function choose(id: string) {
		onValueChange(id);
		setOpen(false);
	}

	function move(delta: number) {
		if (flat.length === 0) return;
		const next = (activeIndex + delta + flat.length) % flat.length;
		setActive(next);
		const target = flat[next];
		if (target) document.getElementById(optionId(target.id))?.scrollIntoView({ block: "nearest" });
	}

	function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
		if (e.key === "ArrowDown") {
			e.preventDefault();
			move(1);
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			move(-1);
		} else if (e.key === "Enter") {
			e.preventDefault();
			const hit = flat[activeIndex];
			if (hit) choose(hit.id);
		}
	}

	const selectedState = selected ? stateOfService(selected) : null;
	const activeService = flat[activeIndex];

	return (
		<PopoverPrimitive.Root
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) {
					setQuery("");
					const all = groupForPicker(items).flatMap((g) => g.services);
					setActive(
						Math.max(
							0,
							all.findIndex((s) => s.id === value),
						),
					);
				}
			}}
		>
			<PopoverPrimitive.Trigger
				role="combobox"
				aria-label="Service"
				aria-expanded={open}
				aria-controls={open ? listId : undefined}
				className={cn(
					"flex h-10 w-full items-center justify-between gap-3 rounded-md border border-line-strong bg-surface-1 px-3 text-left text-[13px] outline-none",
					"transition-[border-color,box-shadow] duration-150 hover:border-white/20",
					"focus-visible:border-accent focus-visible:ring-[3px] focus-visible:ring-accent/20",
				)}
			>
				{selected && selectedState ? (
					<span className="flex min-w-0 items-center gap-2.5">
						<StatusDot
							tone={selectedState.tone}
							live={selectedState.live}
							label={selectedState.label}
						/>
						<span className="truncate text-fg">{selected.name}</span>
						<span className="truncate text-xs text-faint">
							{selected.projectName} / {selected.environmentName}
						</span>
					</span>
				) : (
					<span className="text-faint">Choose a service</span>
				)}
				<CaretUpDown aria-hidden className="size-3.5 shrink-0 text-faint" />
			</PopoverPrimitive.Trigger>
			<PopoverPrimitive.Portal>
				<PopoverPrimitive.Content
					align="start"
					sideOffset={6}
					className="z-[60] w-[var(--radix-popover-trigger-width)] min-w-64 overflow-hidden rounded-lg border border-line-strong bg-surface-2 shadow-pop data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out"
				>
					<div className="flex items-center gap-2 border-b px-2.5">
						<MagnifyingGlass aria-hidden className="size-4 shrink-0 text-faint" />
						<input
							value={query}
							onChange={(e) => {
								setQuery(e.target.value);
								setActive(0);
							}}
							onKeyDown={onKeyDown}
							placeholder="Search by service, project or environment"
							aria-label="Search services"
							aria-controls={listId}
							aria-activedescendant={activeService ? optionId(activeService.id) : undefined}
							role="combobox"
							aria-expanded
							className="h-9 w-full bg-transparent text-[13px] text-fg outline-none placeholder:text-faint"
						/>
					</div>
					<div
						id={listId}
						role="listbox"
						aria-label="Services"
						className="max-h-72 overflow-y-auto p-1"
					>
						{flat.length === 0 ? (
							<p className="px-2 py-6 text-center text-xs text-muted">No services match</p>
						) : (
							groups.map((group) => (
								// biome-ignore lint/a11y/useSemanticElements: a fieldset is not allowed inside a listbox; role=group is the ARIA pattern for option groups
								<div key={group.key} role="group" aria-labelledby={`${listId}-g-${group.key}`}>
									<p id={`${listId}-g-${group.key}`} className="eyebrow truncate px-2 pt-2 pb-1">
										{group.label}
									</p>
									{group.services.map((s) => {
										const state = stateOfService(s);
										const index = position.get(s.id) ?? 0;
										return (
											// biome-ignore lint/a11y/useKeyWithClickEvents: keys are handled by the search input (aria-activedescendant)
											<div
												key={s.id}
												id={optionId(s.id)}
												role="option"
												tabIndex={-1}
												aria-selected={s.id === value}
												onPointerMove={() => setActive(index)}
												onClick={() => choose(s.id)}
												className={cn(
													"flex cursor-default items-center justify-between gap-3 rounded-md px-2 py-1.5 text-[13px] text-fg",
													index === activeIndex && "bg-white/[0.07]",
												)}
											>
												<span className="flex min-w-0 items-center gap-2.5">
													<StatusDot tone={state.tone} live={state.live} label={state.label} />
													<span className="truncate">{s.name}</span>
												</span>
												<span className="flex shrink-0 items-center gap-2">
													<span className="text-[11px] text-faint">{kindLabel(s)}</span>
													{s.id === value ? (
														<Check aria-hidden weight="bold" className="size-3.5 text-accent" />
													) : null}
												</span>
											</div>
										);
									})}
								</div>
							))
						)}
					</div>
				</PopoverPrimitive.Content>
			</PopoverPrimitive.Portal>
		</PopoverPrimitive.Root>
	);
}
