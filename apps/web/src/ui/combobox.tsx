import { CaretUpDown, Check, MagnifyingGlass } from "@phosphor-icons/react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { type KeyboardEvent, type ReactNode, useId, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { rankItems } from "@/lib/search";
import { useFieldControl } from "./field";

interface ComboboxOption {
	value: string;
	label: string;
	hint?: ReactNode;
	keywords?: readonly string[];
}

export interface ComboboxProps {
	options: readonly ComboboxOption[];
	value?: string;
	onValueChange?: (value: string) => void;
	placeholder?: string;
	searchPlaceholder?: string;
	emptyLabel?: string;
	disabled?: boolean;
	invalid?: boolean;
	id?: string;
	className?: string;
}

export function Combobox({
	options,
	value,
	onValueChange,
	placeholder = "Select",
	searchPlaceholder = "Search",
	emptyLabel = "No matches",
	disabled,
	invalid,
	id,
	className,
}: ComboboxProps) {
	const field = useFieldControl(id);
	const listId = useId();
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const listRef = useRef<HTMLDivElement>(null);
	const isInvalid = invalid ?? field["aria-invalid"] === true;

	const ranked = useMemo(
		() => rankItems(options, query, (o) => [o.label, o.value, ...(o.keywords ?? [])]),
		[options, query],
	);
	const selected = options.find((o) => o.value === value);
	const activeIndex = Math.min(active, Math.max(ranked.length - 1, 0));

	function choose(next: string) {
		onValueChange?.(next);
		setOpen(false);
	}

	function move(delta: number) {
		if (ranked.length === 0) return;
		const next = (activeIndex + delta + ranked.length) % ranked.length;
		setActive(next);
		listRef.current?.children[next]?.scrollIntoView({ block: "nearest" });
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
			const hit = ranked[activeIndex];
			if (hit) choose(hit.item.value);
		}
	}

	return (
		<PopoverPrimitive.Root
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) {
					setQuery("");
					setActive(0);
				}
			}}
		>
			<PopoverPrimitive.Trigger
				{...field}
				role="combobox"
				aria-expanded={open}
				aria-controls={open ? listId : undefined}
				aria-invalid={isInvalid || undefined}
				disabled={disabled}
				className={cn(
					"flex h-8 w-full items-center justify-between gap-2 rounded-md border bg-surface-1 px-2.5 text-left text-[13px] outline-none",
					"transition-[border-color,box-shadow] duration-150 hover:border-white/20",
					"focus-visible:border-accent focus-visible:ring-[3px] focus-visible:ring-accent/20",
					"disabled:cursor-not-allowed disabled:opacity-50",
					isInvalid ? "border-danger/60" : "border-line-strong",
					className,
				)}
			>
				<span className={cn("truncate", selected ? "text-fg" : "text-faint")}>
					{selected?.label ?? placeholder}
				</span>
				<CaretUpDown aria-hidden className="size-3.5 shrink-0 text-faint" />
			</PopoverPrimitive.Trigger>
			<PopoverPrimitive.Portal>
				<PopoverPrimitive.Content
					align="start"
					sideOffset={6}
					className="z-[60] w-[var(--radix-popover-trigger-width)] min-w-56 overflow-hidden rounded-lg border border-line-strong bg-surface-2 shadow-pop data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out"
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
							placeholder={searchPlaceholder}
							aria-label={searchPlaceholder}
							aria-controls={listId}
							aria-activedescendant={ranked[activeIndex] ? `${listId}-${activeIndex}` : undefined}
							role="combobox"
							aria-expanded
							className="h-9 w-full bg-transparent text-[13px] text-fg outline-none placeholder:text-faint"
						/>
					</div>
					<div
						id={listId}
						ref={listRef}
						role="listbox"
						aria-label={searchPlaceholder}
						className="max-h-60 overflow-y-auto p-1"
					>
						{ranked.length === 0 ? (
							<p className="px-2 py-6 text-center text-xs text-muted">{emptyLabel}</p>
						) : (
							ranked.map(({ item }, i) => (
								// biome-ignore lint/a11y/useKeyWithClickEvents: keys are handled by the combobox input (aria-activedescendant)
								<div
									key={item.value}
									id={`${listId}-${i}`}
									role="option"
									tabIndex={-1}
									aria-selected={item.value === value}
									onPointerMove={() => setActive(i)}
									onClick={() => choose(item.value)}
									className={cn(
										"flex cursor-default items-center justify-between gap-3 rounded-md px-2 py-1.5 text-[13px] text-fg",
										i === activeIndex && "bg-white/[0.07]",
									)}
								>
									<span className="truncate">{item.label}</span>
									<span className="flex items-center gap-2">
										{item.hint ? (
											<span className="num text-[11px] text-faint">{item.hint}</span>
										) : null}
										{item.value === value ? (
											<Check weight="bold" className="size-3.5 text-accent" />
										) : null}
									</span>
								</div>
							))
						)}
					</div>
				</PopoverPrimitive.Content>
			</PopoverPrimitive.Portal>
		</PopoverPrimitive.Root>
	);
}
