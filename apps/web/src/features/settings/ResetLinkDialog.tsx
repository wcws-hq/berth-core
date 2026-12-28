import { useMutation } from "@tanstack/react-query";
import { minutesLeft } from "@/features/auth/reset-model";
import { FormAlert, formatDateTime } from "@/features/org/shared-ui";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { Dialog, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";

export interface ResetLinkTarget {
	userId: string;
	email: string;
}

/** The link, shown once. Nothing here can be fetched again: the server keeps only a hash. */
export function ResetLinkResult({
	email,
	resetUrl,
	expiresAt,
	now,
	onDone,
}: {
	email: string;
	resetUrl: string;
	expiresAt: string;
	now?: number;
	onDone: () => void;
}) {
	const left = minutesLeft(expiresAt, now);
	return (
		<div className="flex flex-col gap-4">
			<dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-y-2 text-[13px]">
				<dt className="text-muted">Account</dt>
				<dd className="num truncate text-fg">{email}</dd>
				<dt className="text-muted">Expires</dt>
				<dd className="num text-fg">
					{formatDateTime(expiresAt)} ({left} {left === 1 ? "minute" : "minutes"} from now)
				</dd>
			</dl>
			<Field
				label="Reset link"
				helper="No email is sent. Copy the link and give it to them yourself, in a private message or in person."
			>
				<Input
					mono
					readOnly
					value={resetUrl}
					onFocus={(e) => e.currentTarget.select()}
					trailing={<CopyButton value={resetUrl} label="Copy reset link" />}
				/>
			</Field>
			<FormAlert tone="warn">
				The link is shown only now and works once. Whoever opens it can set a password for this
				account, and every session of the account ends when they do. Two-factor authentication stays
				on.
			</FormAlert>
			<DialogFooter>
				<Button variant="primary" onClick={onDone}>
					Done
				</Button>
			</DialogFooter>
		</div>
	);
}

/** Members page action: confirm, create the link, show it once. */
export function ResetLinkDialog({
	target,
	onOpenChange,
}: {
	target: ResetLinkTarget | null;
	onOpenChange: (open: boolean) => void;
}) {
	const trpc = useTRPC();
	const create = useMutation(trpc.passwordReset.create.mutationOptions());

	function close(next: boolean) {
		onOpenChange(next);
		if (!next) setTimeout(() => create.reset(), 200);
	}

	return (
		<Dialog open={target !== null} onOpenChange={close}>
			<DialogContent
				title={create.data ? "Reset link created" : "Create a reset link?"}
				description={
					create.data
						? "Give this link to the person who lost their password."
						: "The person opens the link and chooses a new password. A link made earlier for this account stops working."
				}
			>
				{create.data ? (
					<ResetLinkResult
						email={create.data.email}
						resetUrl={create.data.resetUrl}
						expiresAt={create.data.expiresAt}
						onDone={() => close(false)}
					/>
				) : (
					<div className="flex flex-col gap-4">
						{create.isError ? <FormAlert>{apiError(create.error).message}</FormAlert> : null}
						<p className="text-[13px] text-muted">
							Account: <span className="num text-fg">{target?.email}</span>
						</p>
						<DialogFooter>
							<Button variant="ghost" onClick={() => close(false)} disabled={create.isPending}>
								Cancel
							</Button>
							<Button
								variant="primary"
								loading={create.isPending}
								loadingLabel="Creating"
								onClick={() => target && create.mutate({ userId: target.userId })}
							>
								Create reset link
							</Button>
						</DialogFooter>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
