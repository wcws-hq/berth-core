import { ArrowLeft, ArrowRight, LockKey, Rocket } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { fieldErrors } from "@/auth/schemas";
import { useAuthSession } from "@/auth/session";
import { CommandBlock } from "@/features/auth/CommandBlock";
import { FormAlert } from "@/features/org/shared-ui";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { PasswordInput } from "@/ui/password-input";
import { Skeleton } from "@/ui/skeleton";
import { passwordStrength } from "./password";
import { StrengthMeter } from "./StrengthMeter";
import {
	classifySetupFailure,
	organizationSchema,
	ownerSchema,
	parseSetupFragment,
	resolveSetupView,
	slugPreview,
} from "./setup-model";

const SETUP_COMMAND = "pnpm wcws setup-token";

function TokenProblem({ title, description }: { title: string; description: string }) {
	return (
		<div className="flex flex-col gap-5">
			<div>
				<span className="mb-4 grid size-9 place-items-center rounded-lg border border-warn/30 bg-warn-soft text-warn">
					<LockKey aria-hidden className="size-[18px]" />
				</span>
				<h1 className="text-[22px] font-semibold tracking-tight text-fg">{title}</h1>
				<p className="mt-1.5 text-[13px] leading-relaxed text-muted">{description}</p>
			</div>
			<CommandBlock command={SETUP_COMMAND} />
			<p className="text-xs leading-relaxed text-faint">
				The command prints the full setup link. It is created on the machine that runs the control
				plane and is also written to the API log at first start.
			</p>
		</div>
	);
}

type Step = "owner" | "organization";

export function SetupPage() {
	const trpc = useTRPC();
	const navigate = useNavigate();
	const { refetch } = useAuthSession();
	const { hash } = useLocation();
	const token = useMemo(() => parseSetupFragment(hash), [hash]);
	const status = useQuery({ ...trpc.setup.status.queryOptions(), staleTime: 0 });

	const [step, setStep] = useState<Step>("owner");
	const [owner, setOwner] = useState({ name: "", email: "", password: "", confirm: "" });
	const [organizationName, setOrganizationName] = useState("");
	const [touched, setTouched] = useState<Record<string, boolean>>({});
	const [submitted, setSubmitted] = useState<Step | null>(null);
	const [serverFields, setServerFields] = useState<Record<string, string>>({});
	const [banner, setBanner] = useState<string | null>(null);
	const [tokenRejected, setTokenRejected] = useState(false);
	const [closedMeanwhile, setClosedMeanwhile] = useState(false);

	const complete = useMutation(
		trpc.setup.complete.mutationOptions({
			onSuccess: async () => {
				await refetch();
				void navigate("/", { replace: true });
			},
			onError: (error) => {
				const failure = classifySetupFailure(apiError(error));
				switch (failure.kind) {
					case "invalid-token":
						setTokenRejected(true);
						break;
					case "closed":
						setClosedMeanwhile(true);
						break;
					case "rate-limited":
						setBanner("Too many attempts. Wait a minute and try again.");
						break;
					case "fields": {
						setServerFields(failure.fields);
						setBanner("The server rejected some of the details. Check the highlighted fields.");
						if (failure.fields.organizationName) setStep("organization");
						else setStep("owner");
						break;
					}
					case "other":
						setBanner(failure.message);
						break;
				}
			},
		}),
	);

	const view = resolveSetupView({
		statusPending: status.isPending,
		statusFailed: status.isError,
		needsSetup: status.data?.needsSetup,
		token,
	});

	if (view.kind === "loading") return <Skeleton className="h-64 w-full" />;
	if (view.kind === "unavailable") {
		return (
			<ErrorState
				title="Could not reach the control plane"
				description="Setup needs the API to be running. Start it, then try again."
				error={status.error ?? undefined}
				onRetry={() => void status.refetch()}
				retrying={status.isFetching}
			/>
		);
	}
	if (view.kind === "closed" || closedMeanwhile) {
		return (
			<EmptyState
				variant="inline"
				icon={LockKey}
				title="Setup is already complete"
				description="This instance has an owner. First-run setup is closed for good. Sign in, or ask an organization owner for an invitation."
				actions={
					<Button asChild variant="primary">
						<Link to="/sign-in">Go to sign in</Link>
					</Button>
				}
			/>
		);
	}
	if (view.kind === "missing-token") {
		return (
			<TokenProblem
				title="Setup link needed"
				description="First-run setup is protected by a one-time token that travels in the link after the # sign. Open the full link, or print it again on the machine that runs the control plane."
			/>
		);
	}
	if (tokenRejected) {
		return (
			<TokenProblem
				title="That setup token was not accepted"
				description="The token is wrong, was replaced, or has expired. Print the current setup link and open it."
			/>
		);
	}

	const ownerParsed = ownerSchema.safeParse(owner);
	const ownerErrors = ownerParsed.success ? {} : fieldErrors<string>(ownerParsed.error);
	const orgParsed = organizationSchema.safeParse({ organizationName });
	const orgErrors = orgParsed.success ? {} : fieldErrors<string>(orgParsed.error);
	const strength = passwordStrength(owner.password);

	const show = (name: string, errors: Record<string, string | undefined>) =>
		serverFields[name] ?? (touched[name] || submitted ? errors[name] : undefined);
	const touch = (name: string) => setTouched((t) => ({ ...t, [name]: true }));
	const setOwnerField = (name: keyof typeof owner, value: string) => {
		setOwner((o) => ({ ...o, [name]: value }));
		setServerFields(({ [name]: _drop, ...rest }) => rest);
	};

	function nextStep(e: FormEvent) {
		e.preventDefault();
		setSubmitted("owner");
		setBanner(null);
		if (ownerParsed.success) setStep("organization");
	}

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted("organization");
		setBanner(null);
		if (!ownerParsed.success || !orgParsed.success || view.kind !== "form") return;
		complete.mutate({
			token: view.token,
			name: ownerParsed.data.name,
			email: ownerParsed.data.email,
			password: ownerParsed.data.password,
			organizationName: orgParsed.data.organizationName,
		});
	}

	const header = (
		<div>
			<div className="mb-5 flex items-center gap-3">
				<span className="grid size-9 place-items-center rounded-lg border border-accent-line bg-accent-soft text-accent">
					<Rocket aria-hidden className="size-[18px]" />
				</span>
				<ol className="num flex items-center gap-2 text-xs text-faint" aria-label="Progress">
					{(["owner", "organization"] as const).map((s, i) => (
						<li
							key={s}
							aria-current={step === s ? "step" : undefined}
							className={cn("flex items-center gap-2", step === s && "text-fg")}
						>
							{i > 0 ? <span aria-hidden className="h-px w-5 bg-line-strong" /> : null}
							{i + 1}. {s === "owner" ? "Owner" : "Organization"}
						</li>
					))}
				</ol>
			</div>
			<h1 className="text-[22px] font-semibold tracking-tight text-fg">
				{step === "owner" ? "Create the owner account" : "Name your organization"}
			</h1>
			<p className="mt-1.5 text-[13px] text-muted">
				{step === "owner"
					? "The owner has every permission and cannot be locked out by other members."
					: "Projects, members and policy live inside an organization. You can add more people afterwards."}
			</p>
		</div>
	);

	if (step === "owner") {
		return (
			<form
				onSubmit={nextStep}
				noValidate
				className="flex flex-col gap-5"
				aria-label="Create owner"
			>
				{header}
				<Field label="Full name" error={show("name", ownerErrors)}>
					<Input
						name="name"
						autoComplete="name"
						size="lg"
						autoFocus
						value={owner.name}
						onChange={(e) => setOwnerField("name", e.target.value)}
						onBlur={() => owner.name && touch("name")}
					/>
				</Field>
				<Field label="Email" error={show("email", ownerErrors)}>
					<Input
						type="email"
						name="email"
						autoComplete="username"
						autoCapitalize="none"
						spellCheck={false}
						size="lg"
						value={owner.email}
						onChange={(e) => setOwnerField("email", e.target.value)}
						onBlur={() => owner.email && touch("email")}
					/>
				</Field>
				<div className="flex flex-col gap-2.5">
					<Field label="Password" error={show("password", ownerErrors)}>
						<PasswordInput
							name="password"
							autoComplete="new-password"
							size="lg"
							value={owner.password}
							onChange={(e) => setOwnerField("password", e.target.value)}
							onBlur={() => owner.password && touch("password")}
						/>
					</Field>
					<StrengthMeter password={owner.password} />
				</div>
				<Field label="Confirm password" error={show("confirm", ownerErrors)}>
					<PasswordInput
						name="confirm"
						autoComplete="new-password"
						size="lg"
						value={owner.confirm}
						onChange={(e) => setOwnerField("confirm", e.target.value)}
						onBlur={() => owner.confirm && touch("confirm")}
					/>
				</Field>
				<Button
					type="submit"
					variant="primary"
					size="lg"
					trailingIcon={<ArrowRight className="size-4" />}
					disabled={owner.password !== "" && strength.level === 0}
				>
					Continue
				</Button>
			</form>
		);
	}

	return (
		<form
			onSubmit={submit}
			noValidate
			className="flex flex-col gap-5"
			aria-label="Create organization"
		>
			{header}
			{banner ? <FormAlert>{banner}</FormAlert> : null}
			<Field
				label="Organization name"
				error={show("organizationName", orgErrors)}
				helper={
					organizationName.trim() ? (
						<>
							Slug <span className="num text-fg">{slugPreview(organizationName)}</span>. It is part
							of every container and namespace name and cannot be changed later.
						</>
					) : undefined
				}
			>
				<Input
					name="organizationName"
					size="lg"
					autoFocus
					placeholder="Halloran Supply"
					value={organizationName}
					disabled={complete.isPending}
					onChange={(e) => {
						setOrganizationName(e.target.value);
						setServerFields(({ organizationName: _drop, ...rest }) => rest);
					}}
					onBlur={() => organizationName && touch("organizationName")}
				/>
			</Field>
			<dl className="divide-y divide-line rounded-lg border text-[13px]">
				<div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
					<dt className="text-muted">Owner</dt>
					<dd className="num truncate text-fg">{owner.email}</dd>
				</div>
			</dl>
			<div className="flex gap-2">
				<Button
					variant="outline"
					size="lg"
					disabled={complete.isPending}
					leadingIcon={<ArrowLeft className="size-4" />}
					onClick={() => setStep("owner")}
				>
					Back
				</Button>
				<Button
					type="submit"
					variant="primary"
					size="lg"
					className="flex-1"
					loading={complete.isPending}
					loadingLabel="Creating"
				>
					Create and sign in
				</Button>
			</div>
		</form>
	);
}
