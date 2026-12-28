import { type FormEvent, useState } from "react";
import { authClient } from "@/auth/client";
import { FormAlert } from "@/features/org/shared-ui";
import { passwordStrength } from "@/features/setup/password";
import { StrengthMeter } from "@/features/setup/StrengthMeter";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { PasswordInput } from "@/ui/password-input";
import { toast } from "@/ui/toast";
import { authCall } from "./auth-call";

export function PasswordSection() {
	const [values, setValues] = useState({ current: "", next: "", confirm: "" });
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [submitted, setSubmitted] = useState(false);

	const problems = {
		current: values.current ? undefined : "Enter your current password.",
		next: passwordStrength(values.next).level === 0 ? "Use at least 12 characters." : undefined,
		confirm: values.next === values.confirm ? undefined : "The passwords do not match.",
	};

	async function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		setError(null);
		if (problems.current || problems.next || problems.confirm) return;
		setBusy(true);
		try {
			await authCall(
				authClient.changePassword({
					currentPassword: values.current,
					newPassword: values.next,
					revokeOtherSessions: true,
				}),
				"Could not change the password.",
			);
			setValues({ current: "", next: "", confirm: "" });
			setSubmitted(false);
			toast.success("Password changed", { description: "Other sessions were signed out." });
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not change the password.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<form
			onSubmit={submit}
			noValidate
			className="flex max-w-md flex-col gap-5"
			aria-label="Change password"
		>
			{error ? <FormAlert>{error}</FormAlert> : null}
			<Field label="Current password" error={submitted ? problems.current : undefined}>
				<PasswordInput
					autoComplete="current-password"
					value={values.current}
					disabled={busy}
					onChange={(e) => setValues((v) => ({ ...v, current: e.target.value }))}
				/>
			</Field>
			<div className="flex flex-col gap-2.5">
				<Field label="New password" error={submitted ? problems.next : undefined}>
					<PasswordInput
						autoComplete="new-password"
						value={values.next}
						disabled={busy}
						onChange={(e) => setValues((v) => ({ ...v, next: e.target.value }))}
					/>
				</Field>
				<StrengthMeter password={values.next} />
			</div>
			<Field label="Confirm new password" error={submitted ? problems.confirm : undefined}>
				<PasswordInput
					autoComplete="new-password"
					value={values.confirm}
					disabled={busy}
					onChange={(e) => setValues((v) => ({ ...v, confirm: e.target.value }))}
				/>
			</Field>
			<div>
				<Button type="submit" variant="outline" loading={busy} loadingLabel="Changing">
					Change password
				</Button>
			</div>
		</form>
	);
}
