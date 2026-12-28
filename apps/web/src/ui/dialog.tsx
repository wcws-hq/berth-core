import { X } from "@phosphor-icons/react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { type ComponentProps, type ReactNode, useState } from "react";
import { cn } from "@/lib/cn";
import { Button } from "./button";
import { IconButton } from "./icon-button";
import { Input } from "./input";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export function DialogOverlay({
	className,
	...props
}: ComponentProps<typeof DialogPrimitive.Overlay>) {
	return (
		<DialogPrimitive.Overlay
			className={cn(
				"fixed inset-0 z-50 bg-black/70 data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out",
				className,
			)}
			{...props}
		/>
	);
}

const widths = { sm: "max-w-sm", md: "max-w-md", lg: "max-w-xl", xl: "max-w-3xl" } as const;

export interface DialogContentProps
	extends Omit<ComponentProps<typeof DialogPrimitive.Content>, "title"> {
	title: ReactNode;
	description?: ReactNode;
	size?: keyof typeof widths;
	hideClose?: boolean;
}

export function DialogContent({
	title,
	description,
	size = "md",
	hideClose,
	className,
	children,
	...props
}: DialogContentProps) {
	return (
		<DialogPrimitive.Portal>
			<DialogOverlay />
			<DialogPrimitive.Content
				className={cn(
					"fixed top-1/2 left-1/2 z-50 w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 outline-none",
					"flex max-h-[min(85dvh,44rem)] flex-col rounded-xl border border-line-strong bg-surface-1 shadow-sheet",
					"data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
					widths[size],
					className,
				)}
				{...props}
			>
				<div className="flex items-start justify-between gap-4 border-b px-5 py-4">
					<div className="min-w-0">
						<DialogPrimitive.Title className="text-[15px] font-medium tracking-tight text-fg">
							{title}
						</DialogPrimitive.Title>
						{description ? (
							<DialogPrimitive.Description className="mt-1 text-[13px] text-muted">
								{description}
							</DialogPrimitive.Description>
						) : (
							<DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
						)}
					</div>
					{hideClose ? null : (
						<DialogPrimitive.Close asChild>
							<IconButton label="Close" icon={<X />} size="sm" tooltip={false} />
						</DialogPrimitive.Close>
					)}
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
			</DialogPrimitive.Content>
		</DialogPrimitive.Portal>
	);
}

export function DialogFooter({ className, ...props }: ComponentProps<"div">) {
	return (
		<div
			className={cn(
				"-mx-5 -mb-4 mt-5 flex items-center justify-end gap-2 border-t bg-black/30 px-5 py-3",
				className,
			)}
			{...props}
		/>
	);
}

export interface ConfirmDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: ReactNode;
	confirmLabel: string;
	onConfirm: () => void | Promise<void>;
	tone?: "default" | "danger";
	/** The user must type this exact text before the confirm button enables. */
	requireText?: string;
}

export function ConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	onConfirm,
	tone = "default",
	requireText,
}: ConfirmDialogProps) {
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const locked = requireText !== undefined && typed !== requireText;

	async function confirm() {
		setBusy(true);
		try {
			await onConfirm();
			onOpenChange(false);
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) setTyped("");
				onOpenChange(next);
			}}
		>
			<DialogContent title={title} description={description} size="sm">
				{requireText !== undefined ? (
					<div className="flex flex-col gap-2">
						<label htmlFor="confirm-text" className="text-xs text-muted">
							Type <span className="num text-fg">{requireText}</span> to confirm
						</label>
						<Input
							id="confirm-text"
							value={typed}
							onChange={(e) => setTyped(e.target.value)}
							autoComplete="off"
							mono
						/>
					</div>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button
						variant={tone === "danger" ? "danger" : "primary"}
						disabled={locked}
						loading={busy}
						onClick={confirm}
					>
						{confirmLabel}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
