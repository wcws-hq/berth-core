import { ArrowsClockwise, LockKey } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { PasswordInput } from "@/ui/password-input";
import { generatePassword, MIN_PASSWORD_LENGTH } from "../secret-refs";

type Mode = "idle" | "choose" | "own" | "generated";

export interface PasswordCellProps {
	/** The new password waiting to be stored on save; "" when none. */
	value: string;
	onChange: (next: string) => void;
	/** A password is already stored as an environment secret. */
	stored: boolean;
	/** The secret that holds (or will hold) the password. */
	secretName: string;
	label: string;
	disabled?: boolean;
}

/**
 * Sets or rotates one user's password. A generated password is shown once, in the clear, with a
 * copy button: it is stored as a secret when the draft is saved and cannot be read here afterwards.
 */
export function PasswordCell({
	value,
	onChange,
	stored,
	secretName,
	label,
	disabled,
}: PasswordCellProps) {
	const [mode, setMode] = useState<Mode>("idle");
	const effective: Mode = mode === "idle" && value !== "" ? "own" : mode;

	function generate() {
		onChange(generatePassword());
		setMode("generated");
	}
	function cancel() {
		onChange("");
		setMode("idle");
	}

	if (disabled) {
		return (
			<p className="flex items-center gap-1.5 text-xs text-muted">
				<LockKey aria-hidden className="size-3.5" />
				{stored ? (
					<>
						Password stored as secret <span className="num text-fg">{secretName}</span>
					</>
				) : (
					"No password set"
				)}
			</p>
		);
	}

	if (effective === "generated" && value !== "") {
		return (
			<div className="flex min-w-0 flex-col gap-1.5">
				<div className="flex items-center gap-1 rounded-md border border-accent-line bg-surface-1 py-1 pr-1 pl-2.5">
					<output
						aria-label={`${label} (generated)`}
						className="num min-w-0 flex-1 text-[13px] break-all"
					>
						{value}
					</output>
					<CopyButton value={value} label="Copy generated password" />
					<Button
						variant="ghost"
						size="sm"
						onClick={generate}
						leadingIcon={<ArrowsClockwise className="size-3.5" />}
					>
						New
					</Button>
				</div>
				<p className="text-xs text-muted">
					Copy it now. It is stored as the secret <span className="num text-fg">{secretName}</span>{" "}
					when you save and is not shown again.{" "}
					<button
						type="button"
						onClick={cancel}
						className="rounded-xs text-accent underline-offset-4 hover:underline focus-ring"
					>
						{stored ? "Keep the current password" : "Cancel"}
					</button>
				</p>
			</div>
		);
	}

	if (effective === "own") {
		return (
			<div className="flex min-w-0 flex-col gap-1.5">
				<PasswordInput
					mono
					aria-label={label}
					value={value}
					placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
					autoComplete="new-password"
					autoFocus={mode === "own"}
					onChange={(e) => onChange(e.target.value)}
				/>
				<p className="text-xs text-muted">
					Stored as the secret <span className="num text-fg">{secretName}</span> when you save.{" "}
					<button
						type="button"
						onClick={cancel}
						className="rounded-xs text-accent underline-offset-4 hover:underline focus-ring"
					>
						{stored ? "Keep the current password" : "Cancel"}
					</button>
				</p>
			</div>
		);
	}

	if (stored && effective === "idle") {
		return (
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<p className="flex items-center gap-1.5 text-xs text-muted">
					<LockKey aria-hidden className="size-3.5" />
					<span>
						Password stored as secret <span className="num text-fg">{secretName}</span>
					</span>
				</p>
				<Button variant="outline" size="sm" onClick={() => setMode("choose")}>
					Rotate
				</Button>
			</div>
		);
	}

	return (
		<div className="flex flex-wrap items-center gap-2">
			<Button variant="outline" size="sm" onClick={generate}>
				Generate password
			</Button>
			<Button variant="ghost" size="sm" onClick={() => setMode("own")}>
				Enter my own
			</Button>
			{stored ? (
				<Button variant="ghost" size="sm" onClick={cancel}>
					Cancel
				</Button>
			) : null}
		</div>
	);
}
