import { type ReactNode, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiError } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Input } from "@/ui/input";

export interface ConfirmActionProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: ReactNode;
	confirmLabel: string;
	/** Runs the action. A rejection keeps the dialog open and shows the API's message inline. */
	onConfirm: () => Promise<unknown>;
	tone?: "default" | "danger";
	/** The user must type this exact text before the button enables. */
	requireText?: string;
	/** Extra controls between the description and the footer (for example a purge-volume choice). */
	children?: ReactNode;
}

/**
 * Confirmation for actions the API may refuse (a registry that is still in use, a restore that
 * fails a precondition). Unlike a fire-and-forget confirm, the refusal stays next to the button.
 */
export function ConfirmAction(props: ConfirmActionProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({
	onOpenChange,
	title,
	description,
	confirmLabel,
	onConfirm,
	tone = "danger",
	requireText,
	children,
}: ConfirmActionProps) {
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const locked = requireText !== undefined && typed !== requireText;

	async function confirm() {
		setBusy(true);
		setError(null);
		try {
			await onConfirm();
			onOpenChange(false);
		} catch (e) {
			setError(apiError(e).message);
		} finally {
			setBusy(false);
		}
	}

	return (
		<DialogContent title={title} description={description} size="sm">
			<form
				className="flex flex-col gap-4"
				onSubmit={(e) => {
					e.preventDefault();
					if (!locked && !busy) void confirm();
				}}
			>
				{children}
				{requireText !== undefined ? (
					<div className="flex flex-col gap-2">
						<label htmlFor="confirm-action-text" className="text-xs text-muted">
							Type <span className="num text-fg">{requireText}</span> to confirm
						</label>
						<Input
							id="confirm-action-text"
							value={typed}
							onChange={(e) => setTyped(e.target.value)}
							autoComplete="off"
							autoCapitalize="none"
							spellCheck={false}
							mono
						/>
					</div>
				) : null}
				{error ? <FormAlert>{error}</FormAlert> : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button
						type="submit"
						variant={tone === "danger" ? "danger" : "primary"}
						disabled={locked}
						loading={busy}
					>
						{confirmLabel}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
