import { ArrowLeft, ShieldCheck, WarningCircle } from "@phosphor-icons/react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { recoverySchema, totpSchema } from "@/auth/schemas";
import type { TwoFactorMethod } from "@/auth/signin-machine";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";

export interface TwoFactorFormProps {
	method: TwoFactorMethod;
	busy: boolean;
	error: string | null;
	onSubmit: (input: { method: TwoFactorMethod; code: string; trustDevice: boolean }) => void;
	onSwitchMethod: (method: TwoFactorMethod) => void;
	onBack: () => void;
}

export function TwoFactorForm({
	method,
	busy,
	error,
	onSubmit,
	onSwitchMethod,
	onBack,
}: TwoFactorFormProps) {
	const [code, setCode] = useState("");
	const [trust, setTrust] = useState(false);
	const [touched, setTouched] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const totp = method === "totp";

	// A fresh code field for each method; re-focus after a failed attempt re-enables it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: both deps are intentional triggers
	useEffect(() => {
		setCode("");
		setTouched(false);
		setSubmitted(false);
	}, [method]);
	useEffect(() => {
		if (!busy) inputRef.current?.focus();
	}, [busy]);

	const schema = totp ? totpSchema : recoverySchema;
	const parsed = schema.safeParse({ code });
	const fieldError =
		(touched || submitted) && !parsed.success ? parsed.error.issues[0]?.message : undefined;

	function submit(e?: FormEvent) {
		e?.preventDefault();
		setSubmitted(true);
		if (parsed.success) onSubmit({ method, code: parsed.data.code, trustDevice: trust });
	}

	return (
		<form
			onSubmit={submit}
			noValidate
			className="flex flex-col gap-5"
			aria-label="Two-factor verification"
		>
			<button
				type="button"
				onClick={onBack}
				disabled={busy}
				className="-ml-1 inline-flex w-fit items-center gap-1.5 rounded-md px-1 py-0.5 text-xs text-muted transition-colors hover:text-fg focus-ring disabled:opacity-50"
			>
				<ArrowLeft aria-hidden className="size-3.5" />
				Use a different account
			</button>

			<div>
				<span className="mb-4 grid size-9 place-items-center rounded-lg border border-accent-line bg-accent-soft text-accent">
					<ShieldCheck aria-hidden className="size-[18px]" />
				</span>
				<h1 className="text-[22px] font-semibold tracking-tight text-fg">
					{totp ? "Two-factor authentication" : "Use a recovery code"}
				</h1>
				<p className="mt-1.5 text-[13px] text-muted">
					{totp
						? "Enter the 6-digit code from your authenticator app."
						: "Enter one of the recovery codes you saved when you enabled two-factor. Each code works once."}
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
			) : null}

			<Field label={totp ? "Authentication code" : "Recovery code"} error={fieldError}>
				<Input
					ref={inputRef}
					name="code"
					mono
					size="lg"
					value={code}
					disabled={busy}
					autoComplete={totp ? "one-time-code" : "off"}
					inputMode={totp ? "numeric" : "text"}
					autoCapitalize="none"
					spellCheck={false}
					maxLength={totp ? 6 : 64}
					placeholder={totp ? "000000" : "xxxxx-xxxxx"}
					className={totp ? "text-center text-lg tracking-[0.5em]" : undefined}
					onChange={(e) => {
						const next = totp ? e.target.value.replace(/\D/g, "").slice(0, 6) : e.target.value;
						setCode(next);
						if (totp && next.length === 6 && !busy) {
							setSubmitted(true);
							onSubmit({ method, code: next, trustDevice: trust });
						}
					}}
					onBlur={() => setTouched(true)}
				/>
			</Field>

			<div className="flex items-center gap-2.5">
				<Checkbox
					id="trust-device"
					checked={trust}
					onCheckedChange={(c) => setTrust(c === true)}
					disabled={busy}
				/>
				<label htmlFor="trust-device" className="cursor-pointer text-[13px] text-muted">
					Trust this device for 30 days
				</label>
			</div>

			<Button
				type="submit"
				variant="primary"
				size="lg"
				className="w-full"
				loading={busy}
				loadingLabel="Verifying"
			>
				Verify
			</Button>

			<button
				type="button"
				onClick={() => onSwitchMethod(totp ? "recovery" : "totp")}
				disabled={busy}
				className="w-fit rounded-xs text-[13px] text-muted underline underline-offset-4 transition-colors hover:text-fg focus-ring disabled:opacity-50"
			>
				{totp ? "Use a recovery code instead" : "Use my authenticator app instead"}
			</button>
		</form>
	);
}
