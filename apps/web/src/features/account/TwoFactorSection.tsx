import { DownloadSimple, ShieldCheck, ShieldSlash } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { authClient } from "@/auth/client";
import { totpSchema } from "@/auth/schemas";
import { FormAlert } from "@/features/org/shared-ui";
import { useMe } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { authCall } from "./auth-call";
import { PasswordPrompt } from "./PasswordPrompt";
import { QrCode } from "./QrCode";
import { groupSecret, recoveryCodesText, totpSecretFromUri } from "./totp";

type Flow =
	| { step: "idle" }
	| { step: "verify"; uri: string; codes: string[] }
	| { step: "codes"; codes: string[]; heading: string };

type Prompt = null | "enable" | "disable" | "regenerate";

function download(name: string, text: string) {
	const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	a.click();
	URL.revokeObjectURL(url);
}

function RecoveryCodes({
	codes,
	heading,
	account,
	onDone,
}: {
	codes: string[];
	heading: string;
	account: string;
	onDone: () => void;
}) {
	const text = recoveryCodesText(codes, account);
	return (
		<div className="flex flex-col gap-4">
			<FormAlert tone="warn">
				{heading} Each code works once and they are not shown again. Store them somewhere safe.
			</FormAlert>
			<ul
				className="num grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border bg-black p-4 text-[13px] text-fg sm:grid-cols-3"
				aria-label="Recovery codes"
			>
				{codes.map((c) => (
					<li key={c}>{c}</li>
				))}
			</ul>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="outline"
					size="sm"
					leadingIcon={<DownloadSimple className="size-4" />}
					onClick={() => download("berth-recovery-codes.txt", text)}
				>
					Download
				</Button>
				<span className="flex items-center gap-1 text-xs text-muted">
					<CopyButton value={codes.join("\n")} label="Copy all codes" /> Copy all
				</span>
				<Button variant="primary" size="sm" className="ml-auto" onClick={onDone}>
					I have saved them
				</Button>
			</div>
		</div>
	);
}

function VerifyEnrollment({
	uri,
	onVerified,
	onCancel,
}: {
	uri: string;
	onVerified: () => Promise<void>;
	onCancel: () => void;
}) {
	const [code, setCode] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const secret = totpSecretFromUri(uri);

	async function submit(e: FormEvent) {
		e.preventDefault();
		const parsed = totpSchema.safeParse({ code });
		if (!parsed.success) {
			setError(parsed.error.issues[0]?.message ?? "Enter the 6-digit code.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await authCall(
				authClient.twoFactor.verifyTotp({ code: parsed.data.code }),
				"That code did not work.",
			);
			await onVerified();
		} catch (err) {
			setError(err instanceof Error ? err.message : "That code did not work.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<form
			onSubmit={submit}
			noValidate
			className="flex flex-col gap-5 sm:flex-row"
			aria-label="Verify authenticator"
		>
			<QrCode value={uri} label="Authenticator setup QR code" />
			<div className="flex min-w-0 flex-1 flex-col gap-4">
				<p className="text-[13px] text-muted">
					Scan the code with an authenticator app, then enter the 6-digit code it shows.
				</p>
				{secret ? (
					<p className="text-xs text-muted">
						Cannot scan? Enter this key instead:{" "}
						<span className="num break-all text-fg">{groupSecret(secret)}</span>
					</p>
				) : null}
				{error ? <FormAlert>{error}</FormAlert> : null}
				<Field label="Verification code">
					<Input
						mono
						inputMode="numeric"
						autoComplete="one-time-code"
						maxLength={6}
						placeholder="000000"
						wrapperClassName="max-w-[10rem]"
						value={code}
						disabled={busy}
						onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
					/>
				</Field>
				<div className="flex gap-2">
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Verifying">
						Verify and enable
					</Button>
					<Button variant="ghost" onClick={onCancel} disabled={busy}>
						Cancel
					</Button>
				</div>
			</div>
		</form>
	);
}

export function TwoFactorSection() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const me = useMe();
	const [flow, setFlow] = useState<Flow>({ step: "idle" });
	const [prompt, setPrompt] = useState<Prompt>(null);

	if (me.isPending) return <Skeleton className="h-24 w-full" />;
	const enabled = me.data?.user.twoFactorEnabled ?? false;
	const account = me.data?.user.email ?? "";
	const refreshMe = () => queryClient.invalidateQueries(trpc.me.get.queryFilter());

	if (flow.step === "verify") {
		return (
			<VerifyEnrollment
				uri={flow.uri}
				onCancel={() => setFlow({ step: "idle" })}
				onVerified={async () => {
					await refreshMe();
					setFlow({
						step: "codes",
						codes: flow.codes,
						heading: "Two-factor authentication is on.",
					});
				}}
			/>
		);
	}
	if (flow.step === "codes") {
		return (
			<RecoveryCodes
				codes={flow.codes}
				heading={flow.heading}
				account={account}
				onDone={() => setFlow({ step: "idle" })}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-center gap-3">
				{enabled ? (
					<Badge tone="success">
						<ShieldCheck weight="fill" className="size-3.5" /> Enabled
					</Badge>
				) : (
					<Badge tone="warn">
						<ShieldSlash weight="fill" className="size-3.5" /> Not enabled
					</Badge>
				)}
				<p className="text-[13px] text-muted">
					{enabled
						? "Sign-in asks for a code from your authenticator app."
						: "Add a second step to sign-in with any authenticator app."}
				</p>
			</div>
			<div className="flex flex-wrap gap-2">
				{enabled ? (
					<>
						<Button variant="outline" onClick={() => setPrompt("regenerate")}>
							New recovery codes
						</Button>
						<Button variant="danger" onClick={() => setPrompt("disable")}>
							Turn off
						</Button>
					</>
				) : (
					<Button variant="primary" onClick={() => setPrompt("enable")}>
						Set up authenticator app
					</Button>
				)}
			</div>
			<PasswordPrompt
				open={prompt === "enable"}
				onOpenChange={(o) => !o && setPrompt(null)}
				title="Set up two-factor"
				description="Confirm your password to generate a new authenticator secret."
				confirmLabel="Continue"
				onSubmit={async (password) => {
					const data = await authCall(
						authClient.twoFactor.enable({ password }),
						"Could not start setup.",
					);
					if (!data || !("totpURI" in data)) {
						throw new Error("The server did not return an authenticator secret.");
					}
					setFlow({ step: "verify", uri: data.totpURI, codes: data.backupCodes });
				}}
			/>
			<PasswordPrompt
				open={prompt === "regenerate"}
				onOpenChange={(o) => !o && setPrompt(null)}
				title="Generate new recovery codes"
				description="The old codes stop working as soon as new ones are created."
				confirmLabel="Generate"
				onSubmit={async (password) => {
					const data = await authCall(
						authClient.twoFactor.generateBackupCodes({ password }),
						"Could not generate codes.",
					);
					setFlow({
						step: "codes",
						codes: data?.backupCodes ?? [],
						heading: "New recovery codes created.",
					});
				}}
			/>
			<PasswordPrompt
				open={prompt === "disable"}
				onOpenChange={(o) => !o && setPrompt(null)}
				title="Turn off two-factor?"
				description="Your account will be protected by the password alone."
				confirmLabel="Turn off"
				tone="danger"
				onSubmit={async (password) => {
					await authCall(
						authClient.twoFactor.disable({ password }),
						"Could not turn off two-factor.",
					);
					await refreshMe();
					toast.success("Two-factor authentication turned off");
				}}
			/>
		</div>
	);
}
