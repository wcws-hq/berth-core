import { CaretDown } from "@phosphor-icons/react";
import { CommandBlock } from "./CommandBlock";
import { RESET_COMMAND } from "./reset-model";

/**
 * Under the sign-in form: there is no email reset on a self-hosted install, so say who can create a
 * link and show the operator's command. Collapsed so it does not crowd the form.
 */
export function ForgotPasswordHint() {
	return (
		<details className="group rounded-lg border border-line text-[13px]">
			<summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2.5 text-muted select-none hover:text-fg [&::-webkit-details-marker]:hidden">
				Forgot your password?
				<CaretDown
					aria-hidden
					className="size-3.5 shrink-0 text-faint transition-transform group-open:rotate-180"
				/>
			</summary>
			<div className="flex flex-col gap-3 border-t border-line px-3.5 py-3 text-xs leading-relaxed text-muted">
				<p>
					Nothing is sent by email. An administrator of your organization can create a reset link
					for you under Settings, Members. The link works once and expires after 30 minutes.
				</p>
				<p>
					If you are the owner, or nobody else can help, the person who runs this server can print a
					link. In the install folder on the server, run:
				</p>
				<CommandBlock command={RESET_COMMAND} />
			</div>
		</details>
	);
}
