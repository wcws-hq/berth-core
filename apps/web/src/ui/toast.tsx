import { CheckCircle, Info, Warning, WarningOctagon, X } from "@phosphor-icons/react";
import * as ToastPrimitive from "@radix-ui/react-toast";
import { type ReactNode, useSyncExternalStore } from "react";
import { cn } from "@/lib/cn";

type ToastTone = "default" | "success" | "warn" | "danger" | "info";

export interface ToastOptions {
	description?: ReactNode;
	duration?: number;
	action?: { label: string; onClick: () => void };
}

interface ToastItem extends ToastOptions {
	id: number;
	title: string;
	tone: ToastTone;
	open: boolean;
}

let items: readonly ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(next: readonly ToastItem[]) {
	items = next;
	for (const l of listeners) l();
}

function push(tone: ToastTone, title: string, options: ToastOptions = {}): number {
	const id = nextId++;
	emit([...items, { id, title, tone, open: true, ...options }]);
	return id;
}

function dismiss(id: number) {
	emit(items.map((t) => (t.id === id ? { ...t, open: false } : t)));
	// leave time for the exit animation
	window.setTimeout(() => emit(items.filter((t) => t.id !== id)), 300);
}

export const toast = Object.assign(
	(title: string, options?: ToastOptions) => push("default", title, options),
	{
		success: (title: string, options?: ToastOptions) => push("success", title, options),
		warn: (title: string, options?: ToastOptions) => push("warn", title, options),
		error: (title: string, options?: ToastOptions) =>
			push("danger", title, { duration: 8000, ...options }),
		info: (title: string, options?: ToastOptions) => push("info", title, options),
		dismiss,
	},
);

const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => listeners.delete(l);
};
const snapshot = () => items;

const icons = {
	default: null,
	success: <CheckCircle weight="fill" className="size-[18px] text-success" />,
	warn: <Warning weight="fill" className="size-[18px] text-warn" />,
	danger: <WarningOctagon weight="fill" className="size-[18px] text-danger" />,
	info: <Info weight="fill" className="size-[18px] text-info" />,
} as const;

export function Toaster() {
	const list = useSyncExternalStore(subscribe, snapshot, snapshot);
	return (
		<ToastPrimitive.Provider swipeDirection="right" duration={5000} label="Notifications">
			{list.map((t) => (
				<ToastPrimitive.Root
					key={t.id}
					open={t.open}
					duration={t.duration}
					type={t.tone === "danger" ? "foreground" : "background"}
					onOpenChange={(open) => {
						if (!open) dismiss(t.id);
					}}
					className={cn(
						"group pointer-events-auto relative flex items-start gap-3 rounded-lg border border-line-strong bg-surface-2 p-3.5 pr-9 shadow-pop",
						"data-[state=open]:animate-toast-in data-[state=closed]:animate-toast-out",
						"data-[swipe=move]:translate-x-[var(--radix-toast-swipe-move-x)] data-[swipe=cancel]:translate-x-0 data-[swipe=end]:opacity-0",
					)}
				>
					{icons[t.tone]}
					<div className="min-w-0 flex-1">
						<ToastPrimitive.Title className="text-[13px] font-medium text-fg">
							{t.title}
						</ToastPrimitive.Title>
						{t.description ? (
							<ToastPrimitive.Description className="mt-0.5 text-xs leading-relaxed text-muted">
								{t.description}
							</ToastPrimitive.Description>
						) : null}
						{t.action ? (
							<ToastPrimitive.Action altText={t.action.label} asChild>
								<button
									type="button"
									onClick={t.action.onClick}
									className="mt-2 rounded-md border border-line-strong px-2 py-1 text-xs font-medium text-fg transition-colors hover:bg-white/[0.06] focus-ring"
								>
									{t.action.label}
								</button>
							</ToastPrimitive.Action>
						) : null}
					</div>
					<ToastPrimitive.Close
						aria-label="Dismiss"
						className="absolute top-2.5 right-2.5 grid size-6 place-items-center rounded-md text-faint transition-colors hover:bg-white/[0.07] hover:text-fg focus-ring"
					>
						<X className="size-3.5" />
					</ToastPrimitive.Close>
				</ToastPrimitive.Root>
			))}
			<ToastPrimitive.Viewport className="fixed right-0 bottom-0 z-[80] m-0 flex w-full max-w-[26rem] list-none flex-col gap-2 p-4 outline-none max-sm:max-w-none" />
		</ToastPrimitive.Provider>
	);
}
