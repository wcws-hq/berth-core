import { Fingerprint, WarningCircle } from "@phosphor-icons/react";
import { type FormEvent, type ReactNode, useState } from "react";
import { type FieldErrors, fieldErrors, signInSchema } from "@/auth/schemas";
import { FormAlert } from "@/features/org/shared-ui";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { MagneticAction } from "@/ui/magnetic-action";
import { PasswordInput } from "@/ui/password-input";
import { ForgotPasswordHint } from "./ForgotPasswordHint";

type Name = "email" | "password";

export interface CredentialsFormProps {
	busy: "idle" | "password" | "passkey";
	error: string | null;
	passkeySupported: boolean;
	onSubmit: (values: { email: string; password: string }) => void;
	onPasskey: () => void;
	headline?: string | null | undefined;
	subtitle?: string | null | undefined;
	sso?: ReactNode;
	/** A confirmation shown above the form, for example after a password reset. An error replaces it. */
	success?: string | null | undefined;
	/** Called with the email when the person leaves the field, so the page can look up a sign-in for that address. */
	onEmailCommit?: ((email: string) => void) | undefined;
}

export function CredentialsForm({
	busy,
	error,
	passkeySupported,
	onSubmit,
	onPasskey,
	headline,
	subtitle,
	sso,
	success,
	onEmailCommit,
}: CredentialsFormProps) {
	const [values, setValues] = useState({ email: "", password: "" });
	const [touched, setTouched] = useState<Partial<Record<Name, boolean>>>({});
	const [submitted, setSubmitted] = useState(false);

	const parsed = signInSchema.safeParse(values);
	const errors: FieldErrors<Name> = parsed.success ? {} : fieldErrors<Name>(parsed.error);
	// Validation feedback appears after the user leaves a filled field or tries to submit, not while typing
	// and not for a field they never touched (so choosing a passkey does not flag an empty email).
	const visible = (name: Name) => (touched[name] || submitted ? errors[name] : undefined);
	const disabled = busy !== "idle";

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		if (parsed.success) onSubmit(parsed.data);
	}

	return (
		<form onSubmit={submit} noValidate className="flex flex-col gap-5" aria-label="Sign in">
			<div>
				<h1 className="text-[22px] font-semibold tracking-tight text-fg">
					{headline || "Sign in"}
				</h1>
				<p className="mt-1.5 text-[13px] text-muted">
					{subtitle || "Use your Berth account to continue."}
				</p>
			</div>

			{error ? (
				<div
					role="alert"
					className="flex items-start gap-2.5 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2.5 text-[13px] text-danger"
				>
					<WarningCircle aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
					<span>{error}</span>
				</div>
			) : success ? (
				<FormAlert tone="success">{success}</FormAlert>
			) : null}

			<Field label="Email" error={visible("email")}>
				<Input
					type="email"
					name="email"
					autoComplete="username"
					autoCapitalize="none"
					spellCheck={false}
					size="lg"
					placeholder="you@halloran.supply"
					value={values.email}
					disabled={disabled}
					autoFocus
					onChange={(e) => setValues((v) => ({ ...v, email: e.target.value }))}
					onBlur={() => {
						if (!values.email) return;
						setTouched((t) => ({ ...t, email: true }));
						onEmailCommit?.(values.email);
					}}
				/>
			</Field>

			<Field label="Password" error={visible("password")}>
				<PasswordInput
					name="password"
					autoComplete="current-password"
					size="lg"
					placeholder="Your password"
					value={values.password}
					disabled={disabled}
					onChange={(e) => setValues((v) => ({ ...v, password: e.target.value }))}
					onBlur={() => values.password && setTouched((t) => ({ ...t, password: true }))}
				/>
			</Field>

			<MagneticAction disabled={disabled} padding={40} limit={6} fullWidth>
				<Button
					type="submit"
					variant="primary"
					size="lg"
					className="w-full"
					loading={busy === "password"}
					loadingLabel="Signing in"
				>
					Sign in
				</Button>
			</MagneticAction>

			<div className="flex items-center gap-3 text-[11px] text-faint" aria-hidden>
				<span className="h-px flex-1 bg-line" />
				<span className="eyebrow">or</span>
				<span className="h-px flex-1 bg-line" />
			</div>

			<Button
				variant="outline"
				size="lg"
				className="w-full"
				onClick={onPasskey}
				disabled={disabled || !passkeySupported}
				loading={busy === "passkey"}
				loadingLabel="Waiting for your passkey"
				leadingIcon={<Fingerprint className="size-[18px]" />}
			>
				Sign in with a passkey
			</Button>
			{passkeySupported ? null : (
				<p className="-mt-3 text-xs text-faint">This browser does not support passkeys.</p>
			)}
			{sso ? (
				<>
					<div className="flex items-center gap-3 text-[11px] text-faint" aria-hidden>
						<span className="h-px flex-1 bg-line" />
						<span className="eyebrow">or</span>
						<span className="h-px flex-1 bg-line" />
					</div>
					{sso}
				</>
			) : null}
			<ForgotPasswordHint />
			<p className="text-xs leading-relaxed text-faint">
				Accounts are created by invitation. Open the link in your invitation email to join.
			</p>
		</form>
	);
}
