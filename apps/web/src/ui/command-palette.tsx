import { MagnifyingGlass } from "@phosphor-icons/react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { type Command, filterCommands, flattenHits } from "./command-palette-model";
import { DialogOverlay } from "./dialog";
import { Kbd } from "./kbd";

function Highlighted({ text, indices }: { text: string; indices: readonly number[] }) {
	if (indices.length === 0) return <>{text}</>;
	const hit = new Set(indices);
	return (
		<>
			{Array.from(text).map((ch, i) =>
				hit.has(i) ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: characters have no identity, position is the key
					<span key={i} className="text-accent">
						{ch}
					</span>
				) : (
					// biome-ignore lint/suspicious/noArrayIndexKey: characters have no identity, position is the key
					<span key={i}>{ch}</span>
				),
			)}
		</>
	);
}

/** Cmd+K (Ctrl+K elsewhere) toggles the palette from anywhere in the app. */
export function useCommandPaletteHotkey(toggle: () => void) {
	const ref = useRef(toggle);
	ref.current = toggle;
	useEffect(() => {
		function onKey(e: globalThis.KeyboardEvent) {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
				e.preventDefault();
				ref.current();
			}
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
}

export interface CommandPaletteProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	commands: readonly Command[];
	placeholder?: string;
}

export function CommandPalette({
	open,
	onOpenChange,
	commands,
	placeholder = "Search pages and actions",
}: CommandPaletteProps) {
	const listId = useId();
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const listRef = useRef<HTMLDivElement>(null);

	const groups = useMemo(() => filterCommands(commands, query), [commands, query]);
	const flat = useMemo(() => flattenHits(groups), [groups]);
	const activeIndex = Math.min(active, Math.max(flat.length - 1, 0));

	useEffect(() => {
		listRef.current
			?.querySelector(`[data-index="${activeIndex}"]`)
			?.scrollIntoView({ block: "nearest" });
	}, [activeIndex]);

	function run(index: number) {
		const hit = flat[index];
		if (!hit) return;
		onOpenChange(false);
		hit.command.perform();
	}

	function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setActive(flat.length === 0 ? 0 : (activeIndex + 1) % flat.length);
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setActive(flat.length === 0 ? 0 : (activeIndex - 1 + flat.length) % flat.length);
		} else if (e.key === "Enter") {
			e.preventDefault();
			run(activeIndex);
		} else if (e.key === "Home") {
			e.preventDefault();
			setActive(0);
		} else if (e.key === "End") {
			e.preventDefault();
			setActive(Math.max(flat.length - 1, 0));
		}
	}

	let cursor = -1;
	return (
		<DialogPrimitive.Root
			open={open}
			onOpenChange={(next) => {
				if (!next) {
					setQuery("");
					setActive(0);
				}
				onOpenChange(next);
			}}
		>
			<DialogPrimitive.Portal>
				<DialogOverlay />
				<DialogPrimitive.Content
					aria-describedby={undefined}
					className="fixed top-[12dvh] left-1/2 z-50 flex max-h-[min(70dvh,32rem)] w-[calc(100vw-1.5rem)] max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-line-strong bg-surface-1 shadow-sheet outline-none data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out"
				>
					<DialogPrimitive.Title className="sr-only">Command palette</DialogPrimitive.Title>
					<div className="flex items-center gap-3 border-b px-4">
						<MagnifyingGlass aria-hidden className="size-[18px] shrink-0 text-faint" />
						<input
							value={query}
							onChange={(e) => {
								setQuery(e.target.value);
								setActive(0);
							}}
							onKeyDown={onKeyDown}
							placeholder={placeholder}
							aria-label="Search commands"
							role="combobox"
							aria-expanded
							aria-controls={listId}
							aria-activedescendant={flat[activeIndex] ? `${listId}-${activeIndex}` : undefined}
							autoComplete="off"
							spellCheck={false}
							className="h-12 w-full bg-transparent text-[15px] text-fg outline-none placeholder:text-faint"
						/>
						<Kbd>esc</Kbd>
					</div>
					<div
						ref={listRef}
						id={listId}
						role="listbox"
						aria-label="Results"
						className="min-h-0 flex-1 overflow-y-auto p-1.5"
					>
						{flat.length === 0 ? (
							<p className="px-3 py-10 text-center text-[13px] text-muted">
								Nothing matches <span className="num text-fg">{query}</span>
							</p>
						) : (
							groups.map((g) => (
								// biome-ignore lint/a11y/useSemanticElements: listbox option groups use role=group; fieldset is a form element
								<div key={g.group} role="group" aria-label={g.group} className="pb-1">
									<div className="eyebrow px-2.5 pt-2 pb-1">{g.group}</div>
									{g.hits.map((hit) => {
										cursor += 1;
										const index = cursor;
										const isActive = index === activeIndex;
										return (
											// biome-ignore lint/a11y/useKeyWithClickEvents: keys are handled by the search input (aria-activedescendant)
											<div
												key={hit.command.id}
												id={`${listId}-${index}`}
												data-index={index}
												role="option"
												aria-selected={isActive}
												tabIndex={-1}
												onPointerMove={() => setActive(index)}
												onClick={() => run(index)}
												className={cn(
													"flex cursor-default items-center gap-3 rounded-md px-2.5 py-2 text-[13px] text-fg transition-colors",
													isActive && "bg-white/[0.07]",
												)}
											>
												<span
													className={cn(
														"flex size-6 shrink-0 items-center justify-center [&_svg]:size-4",
														isActive ? "text-accent" : "text-muted",
													)}
												>
													{hit.command.icon}
												</span>
												<span className="min-w-0 flex-1 truncate">
													<Highlighted text={hit.command.label} indices={hit.indices} />
												</span>
												{hit.command.hint ? (
													<span className="num hidden truncate text-[11px] text-faint sm:inline">
														{hit.command.hint}
													</span>
												) : null}
												{hit.command.shortcut ? <Kbd>{hit.command.shortcut}</Kbd> : null}
											</div>
										);
									})}
								</div>
							))
						)}
					</div>
					<div className="flex items-center gap-4 border-t px-4 py-2 text-[11px] text-faint max-sm:hidden">
						<span className="flex items-center gap-1.5">
							<Kbd>{"\u2191"}</Kbd>
							<Kbd>{"\u2193"}</Kbd> navigate
						</span>
						<span className="flex items-center gap-1.5">
							<Kbd>{"\u21B5"}</Kbd> select
						</span>
					</div>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
