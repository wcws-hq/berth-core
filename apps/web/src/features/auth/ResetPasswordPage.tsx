import { CheckCircle, Key, WarningCircle } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import { fieldErrors } from "@/auth/schemas";
import { useAuthSession } from "@/auth/session";
import { FormAlert } from "@/features/org/shared-ui";
import { passwordStrength } from "@/features/setup/password";
import { StrengthMeter } from "@/features/setup/StrengthMeter";
import { parseSetupFragment } from "@/features/setup/setup-model";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { PasswordInput } from "@/ui/password-input";
import { Skeleton } from "@/ui/skeleton";
import { CommandBlock } from "./CommandBlock";
import {
	classifyResetFailure,
	minutesLeft,
	RESET_COMMAND,
	resetPasswordSchema,
	resolveResetView,
} from "./reset-model";

export function ResetLinkProblem({ missing }: { missing: boolean }) {
	return (
		<div className="flex flex-col gap-5">
			<EmptyState
				variant="inline"
				icon={WarningCircle}
				title={missing ? "Reset link needed" : "This reset link does not work"}
				description={
					missing
						? "Open the whole link you were given. It ends with a long code after the # sign."
						: "It may have expired, been used already, or been replaced by a newer link. Ask an administrator of your organization for a new one."
				}
				actions={
					<Button asChild variant="outline">
						<Link to="/sign-in">Go to sign in</Link>
					</Button>
				}
			/>
			<div className="flex flex-col gap-2">
				<p className="text-xs leading-relaxed text-faint">
					If you run this server and nobody else can help, print a new link on the server:
				</p>
				<CommandBlock command={RESET_COMMAND} />
			</div>
		</div>
	);
}

export function ResetDone() {
	return (
		<div className="flex flex-col gap-5">
			<div>
				<span className="mb-4 grid size-9 place-items-center rounded-lg border border-success/30 bg-success-soft text-success">
					<CheckCircle aria-hidden weight="fill" className="size-[18px]" />
				</span>
				<h1 className="text-[22px] font-semibold tracking-tight text-fg">Password changed</h1>
				<p className="mt-1.5 text-[13px] leading-relaxed text-muted">
					You were signed out on every device. Sign in with the new password. If you use two-factor
					authentication or a passkey, they work as before.
				</p>
			</div>
			<Button asChild variant="primary" size="lg">
				<Link to="/sign-in?reset=done">Go to sign in</Link>
			</Button>
		</div>
	);
}

/** Route `/reset-password#token=...`: the person chooses a new password with a link an administrator or the server operator made. */
export function ResetPasswordPage() {
	const trpc = useTRPC();
	const { hash } = useLocation();
	const { refetch } = useAuthSession();
	const token = useMemo(() => parseSetupFragment(hash), [hash]);

	const check = useMutation(trpc.passwordReset.check.mutationOptions());
	const { mutate: runCheck } = check;
	useEffect(() => {
		if (token) runCheck({ token });
	}, [token, runCheck]);

	const [values, setValues] = useState({ password: "", confirm: "" });
	const [submitted, setSubmitted] = useState(false);
	const [serverFields, setServerFields] = useState<Record<string, string>>({});
	const [banner, setBanner] = useState<string | null>(null);
	const [linkRejected, setLinkRejected] = useState(false);
	const [done, setDone] = useState(false);

	const redeem = useMutation(
		trpc.passwordReset.redeem.mutationOptions({
			onSuccess: async () => {
				// Every session of this account just ended, this browser's included: let the guards notice.
				await refetch();
				setDone(true);
			},
			onError: (error) => {
				const failure = classifyResetFailure(apiError(error));
				if (failure.kind === "invalid-link") setLinkRejected(true);
				else if (failure.kind === "fields") {
					setServerFields(failure.fields);
					setBanner("The server rejected the password. Check the highlighted fields.");
				} else setBanner(failure.message);
			},
		}),
	);

	if (done) return <ResetDone />;

	const view = resolveResetView({
		token,
		checkPending: !check.isSuccess && !check.isError,
		checkFailed: check.isError,
		check: check.data,
	});
	if (view.kind === "checking") return <Skeleton className="h-64 w-full" />;
	if (view.kind === "unavailable") {
		return (
			<ErrorState
				title="Could not check the reset link"
				description="The control plane did not answer. Try again in a moment."
				error={check.error ?? undefined}
				onRetry={() => token && runCheck({ token })}
				retrying={check.isPending}
			/>
		);
	}
	if (view.kind === "missing-token") return <ResetLinkProblem missing />;
	if (view.kind !== "form" || linkRejected) return <ResetLinkProblem missing={false} />;
	const { token: linkToken, expiresAt } = view;

	const parsed = resetPasswordSchema.safeParse(values);
	const errors = parsed.success ? {} : fieldErrors<"password" | "confirm">(parsed.error);
	const shown = (name: "password" | "confirm") =>
		serverFields[name] ?? (submitted ? errors[name] : undefined);
	const setField = (name: "password" | "confirm", value: string) => {
		setValues((v) => ({ ...v, [name]: value }));
		setServerFields(({ [name]: _drop, ...rest }) => rest);
	};

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		setBanner(null);
		if (!parsed.success) return;
		redeem.mutate({ token: linkToken, password: parsed.data.password });
	}

	const left = expiresAt ? minutesLeft(expiresAt) : null;

	return (
		<form
			onSubmit={submit}
			noValidate
			className="flex flex-col gap-5"
			aria-label="Choose a new password"
		>
			<div>
				<span className="mb-4 grid size-9 place-items-center rounded-lg border border-accent-line bg-accent-soft text-accent">
					<Key aria-hidden className="size-[18px]" />
				</span>
				<h1 className="text-[22px] font-semibold tracking-tight text-fg">Choose a new password</h1>
				<p className="mt-1.5 text-[13px] leading-relaxed text-muted">
					This link works once
					{left !== null ? ` and has about ${left} ${left === 1 ? "minute" : "minutes"} left` : ""}.
					Saving signs you out everywhere else.
				</p>
			</div>
			{banner ? <FormAlert>{banner}</FormAlert> : null}
			<div className="flex flex-col gap-2.5">
				<Field label="New password" error={shown("password")}>
					<PasswordInput
						name="password"
						autoComplete="new-password"
						size="lg"
						autoFocus
						value={values.password}
						disabled={redeem.isPending}
						onChange={(e) => setField("password", e.target.value)}
					/>
				</Field>
				<StrengthMeter password={values.password} />
			</div>
			<Field label="Confirm new password" error={shown("confirm")}>
				<PasswordInput
					name="confirm"
					autoComplete="new-password"
					size="lg"
					value={values.confirm}
					disabled={redeem.isPending}
					onChange={(e) => setField("confirm", e.target.value)}
				/>
			</Field>
			<Button
				type="submit"
				variant="primary"
				size="lg"
				loading={redeem.isPending}
				loadingLabel="Saving"
				disabled={values.password !== "" && passwordStrength(values.password).level === 0}
			>
				Set new password
			</Button>
		</form>
	);
}
