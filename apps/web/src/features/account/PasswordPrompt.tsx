import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { errorMessage } from "@/lib/errors";
import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { PasswordInput } from "@/ui/password-input";

/** Re-asks for the current password before a sensitive change. `onSubmit` throws to show an error. */
export function PasswordPrompt({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	tone = "primary",
	onSubmit,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: string;
	confirmLabel: string;
	tone?: "primary" | "danger";
	onSubmit: (password: string) => Promise<void>;
}) {
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	function reset(next: boolean) {
		if (!next) {
			setPassword("");
			setError(null);
		}
		onOpenChange(next);
	}

	async function submit(e: FormEvent) {
		e.preventDefault();
		if (!password) {
			setError("Enter your current password.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await onSubmit(password);
			reset(false);
		} catch (err) {
			setError(errorMessage(err, "That did not work. Try again."));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog open={open} onOpenChange={reset}>
			<DialogContent title={title} description={description} size="sm">
				<form onSubmit={submit} noValidate className="flex flex-col gap-4" aria-label={title}>
					{error ? <FormAlert>{error}</FormAlert> : null}
					<Field label="Current password">
						<PasswordInput
							autoFocus
							autoComplete="current-password"
							value={password}
							disabled={busy}
							onChange={(e) => setPassword(e.target.value)}
						/>
					</Field>
					<DialogFooter>
						<Button variant="ghost" onClick={() => reset(false)} disabled={busy}>
							Cancel
						</Button>
						<Button type="submit" variant={tone} loading={busy}>
							{confirmLabel}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
