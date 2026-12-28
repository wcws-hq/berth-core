import { EnvelopeSimple, SealCheck, WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { authClient } from "@/auth/client";
import { fieldErrors } from "@/auth/schemas";
import { useAuthSession } from "@/auth/session";
import { authErrorMessage, networkMessage } from "@/features/auth/auth-errors";
import { passwordStrength } from "@/features/setup/password";
import { StrengthMeter } from "@/features/setup/StrengthMeter";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { PasswordInput } from "@/ui/password-input";
import { Skeleton } from "@/ui/skeleton";
import { invitationSignUpSchema } from "./invitation-model";
import { FormAlert, formatDateTime } from "./shared-ui";

export interface InvitationSummaryData {
	organizationName: string;
	role: string;
	email: string;
	expiresAt: string;
}

export function InvitationSummary({
	invitation: inv,
	children,
}: {
	invitation: InvitationSummaryData;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-6">
			<div>
				<span className="mb-4 grid size-9 place-items-center rounded-lg border border-accent-line bg-accent-soft text-accent">
					<EnvelopeSimple aria-hidden className="size-[18px]" />
				</span>
				<h1 className="text-[22px] font-semibold tracking-tight text-fg">
					Join {inv.organizationName}
				</h1>
				<p className="mt-1.5 text-[13px] text-muted">You have been invited to collaborate.</p>
			</div>
			<dl className="divide-y divide-line rounded-lg border text-[13px]">
				<div className="flex items-center justify-between px-3.5 py-2.5">
					<dt className="text-muted">Organization</dt>
					<dd className="font-medium text-fg">{inv.organizationName}</dd>
				</div>
				<div className="flex items-center justify-between px-3.5 py-2.5">
					<dt className="text-muted">Your role</dt>
					<dd>
						<Badge tone="accent">{inv.role}</Badge>
					</dd>
				</div>
				<div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
					<dt className="text-muted">Invited email</dt>
					<dd className="num truncate text-fg">{inv.email}</dd>
				</div>
				<div className="flex items-center justify-between px-3.5 py-2.5">
					<dt className="text-muted">Expires</dt>
					<dd className="num text-fg">{formatDateTime(inv.expiresAt)}</dd>
				</div>
			</dl>
			{children}
		</div>
	);
}

function InvalidInvitation() {
	return (
		<EmptyState
			variant="inline"
			icon={WarningCircle}
			title="This invitation is not valid"
			description="It may have expired, been revoked, or already been used. Ask an organization owner to send a new one."
			actions={
				<Button asChild variant="outline">
					<Link to="/sign-in">Go to sign in</Link>
				</Button>
			}
		/>
	);
}

/** Route `/invite/:invitationId`. */
export function AcceptInvitationPage() {
	const { invitationId = "" } = useParams();
	const trpc = useTRPC();
	const { status, user, refetch } = useAuthSession();
	const preview = useQuery({
		...trpc.org.invitationPreview.queryOptions({ invitationId }),
		retry: false,
		staleTime: 0,
	});

	if (preview.isPending || status === "loading") return <Skeleton className="h-64 w-full" />;
	if (preview.isError) {
		const info = apiError(preview.error);
		if (info.code === "NOT_FOUND") return <InvalidInvitation />;
		return (
			<ErrorState
				title="Could not load the invitation"
				error={preview.error}
				onRetry={() => void preview.refetch()}
				retrying={preview.isFetching}
			/>
		);
	}
	const inv = preview.data;

	if (status === "authenticated" && user) {
		return user.email.toLowerCase() === inv.email.toLowerCase() ? (
			<AcceptForSignedInUser invitationId={invitationId} invitation={inv} />
		) : (
			<WrongAccount invitation={inv} signedInAs={user.email} onSignedOut={() => void refetch()} />
		);
	}
	return inv.hasAccount ? (
		<SignInToAccept invitationId={invitationId} invitation={inv} />
	) : (
		<RegisterToAccept invitationId={invitationId} invitation={inv} />
	);
}

function AcceptForSignedInUser({
	invitationId,
	invitation,
}: {
	invitationId: string;
	invitation: InvitationSummaryData;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const setActive = useMutation(trpc.me.setActiveOrg.mutationOptions());
	const accept = useMutation(
		trpc.org.acceptInvitation.mutationOptions({
			onSuccess: async ({ organizationId }) => {
				await setActive.mutateAsync({ orgId: organizationId }).catch(() => undefined);
				await queryClient.resetQueries();
				void navigate("/", { replace: true });
			},
		}),
	);
	return (
		<InvitationSummary invitation={invitation}>
			{accept.isError ? <FormAlert>{apiError(accept.error).message}</FormAlert> : null}
			<Button
				variant="primary"
				size="lg"
				loading={accept.isPending}
				loadingLabel="Joining"
				leadingIcon={<SealCheck className="size-[18px]" />}
				onClick={() => accept.mutate({ invitationId })}
			>
				Accept invitation
			</Button>
		</InvitationSummary>
	);
}

function WrongAccount({
	invitation,
	signedInAs,
	onSignedOut,
}: {
	invitation: InvitationSummaryData;
	signedInAs: string;
	onSignedOut: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	async function signOut() {
		setBusy(true);
		setError(null);
		try {
			const res = await authClient.signOut();
			if (res.error) setError(authErrorMessage(res.error, "Could not sign out."));
			else onSignedOut();
		} catch (e) {
			setError(networkMessage(e));
		} finally {
			setBusy(false);
		}
	}
	return (
		<InvitationSummary invitation={invitation}>
			<FormAlert tone="warn">
				You are signed in as <span className="num">{signedInAs}</span>, but this invitation was sent
				to <span className="num">{invitation.email}</span>. Sign out to continue with the invited
				account.
			</FormAlert>
			{error ? <FormAlert>{error}</FormAlert> : null}
			<Button variant="outline" size="lg" loading={busy} onClick={() => void signOut()}>
				Sign out
			</Button>
		</InvitationSummary>
	);
}

function SignInToAccept({
	invitationId,
	invitation,
}: {
	invitationId: string;
	invitation: InvitationSummaryData;
}) {
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [twoFactor, setTwoFactor] = useState(false);

	async function submit(e: FormEvent) {
		e.preventDefault();
		if (!password) {
			setError("Enter your password.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const res = await authClient.signIn.email({ email: invitation.email, password });
			if (res.error) {
				setError(authErrorMessage(res.error, "Sign in failed. Try again."));
			} else if (res.data && "twoFactorRedirect" in res.data && res.data.twoFactorRedirect) {
				setTwoFactor(true);
			}
			// On success the session hook flips and this page re-renders with the accept button.
		} catch (err) {
			setError(networkMessage(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<InvitationSummary invitation={invitation}>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-4"
				aria-label="Sign in to accept"
			>
				<p className="text-[13px] text-muted">
					An account already exists for this email. Sign in to accept the invitation.
				</p>
				{error ? <FormAlert>{error}</FormAlert> : null}
				{twoFactor ? (
					<FormAlert tone="warn">
						This account uses two-factor authentication.{" "}
						<Link
							className="underline underline-offset-4"
							to={`/sign-in?next=${encodeURIComponent(`/invite/${invitationId}`)}`}
						>
							Sign in here
						</Link>{" "}
						and you will return to this invitation.
					</FormAlert>
				) : null}
				<Field label="Password">
					<PasswordInput
						name="password"
						autoComplete="current-password"
						size="lg"
						autoFocus
						value={password}
						disabled={busy}
						onChange={(e) => setPassword(e.target.value)}
					/>
				</Field>
				<Button type="submit" variant="primary" size="lg" loading={busy} loadingLabel="Signing in">
					Sign in
				</Button>
			</form>
		</InvitationSummary>
	);
}

function RegisterToAccept({
	invitationId,
	invitation,
}: {
	invitationId: string;
	invitation: InvitationSummaryData;
}) {
	const trpc = useTRPC();
	const navigate = useNavigate();
	const { refetch } = useAuthSession();
	const [values, setValues] = useState({ name: "", password: "", confirm: "" });
	const [submitted, setSubmitted] = useState(false);
	const [serverError, setServerError] = useState<string | null>(null);

	const register = useMutation(
		trpc.org.registerWithInvitation.mutationOptions({
			onSuccess: async () => {
				await refetch();
				void navigate("/", { replace: true });
			},
			onError: (error) => setServerError(apiError(error).message),
		}),
	);

	const parsed = invitationSignUpSchema.safeParse(values);
	const errors = parsed.success ? {} : fieldErrors<"name" | "password" | "confirm">(parsed.error);
	const shown = (name: "name" | "password" | "confirm") => (submitted ? errors[name] : undefined);

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		setServerError(null);
		if (!parsed.success) return;
		register.mutate({ invitationId, name: parsed.data.name, password: parsed.data.password });
	}

	return (
		<InvitationSummary invitation={invitation}>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-4"
				aria-label="Create account"
			>
				{serverError ? <FormAlert>{serverError}</FormAlert> : null}
				<Field label="Full name" error={shown("name")}>
					<Input
						name="name"
						autoComplete="name"
						size="lg"
						autoFocus
						value={values.name}
						disabled={register.isPending}
						onChange={(e) => setValues((v) => ({ ...v, name: e.target.value }))}
					/>
				</Field>
				<div className="flex flex-col gap-2.5">
					<Field label="Password" error={shown("password")}>
						<PasswordInput
							name="password"
							autoComplete="new-password"
							size="lg"
							value={values.password}
							disabled={register.isPending}
							onChange={(e) => setValues((v) => ({ ...v, password: e.target.value }))}
						/>
					</Field>
					<StrengthMeter password={values.password} />
				</div>
				<Field label="Confirm password" error={shown("confirm")}>
					<PasswordInput
						name="confirm"
						autoComplete="new-password"
						size="lg"
						value={values.confirm}
						disabled={register.isPending}
						onChange={(e) => setValues((v) => ({ ...v, confirm: e.target.value }))}
					/>
				</Field>
				<Button
					type="submit"
					variant="primary"
					size="lg"
					loading={register.isPending}
					loadingLabel="Creating account"
					disabled={values.password !== "" && passwordStrength(values.password).level === 0}
				>
					Create account and join
				</Button>
			</form>
		</InvitationSummary>
	);
}
