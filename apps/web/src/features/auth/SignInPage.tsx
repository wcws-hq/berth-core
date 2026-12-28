import { type ReactNode, useReducer } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { authClient } from "@/auth/client";
import { safeNext } from "@/auth/guard";
import { initialSignInState, signInReducer, type TwoFactorMethod } from "@/auth/signin-machine";
import { authErrorMessage, networkMessage } from "./auth-errors";
import { CredentialsForm } from "./CredentialsForm";
import { TwoFactorForm } from "./TwoFactorForm";

export interface SignInPageProps {
	/** Branded wording; the built-in text when absent. */
	headline?: string | null;
	subtitle?: string | null;
	/** Why a single sign-on attempt just failed. */
	notice?: string | null;
	/** Something that went well just before, for example a finished password reset. */
	success?: string | null;
	/** Single sign-on buttons, shown under the password form. */
	sso?: ReactNode;
	/** The email the person typed, for pages that offer a sign-in specific to it. */
	onEmailCommit?: (email: string) => void;
}

export function SignInPage({
	headline,
	subtitle,
	notice,
	success,
	sso,
	onEmailCommit,
}: SignInPageProps = {}) {
	const [state, dispatch] = useReducer(signInReducer, initialSignInState);
	const navigate = useNavigate();
	const [params] = useSearchParams();
	const next = safeNext(params.get("next"));
	const passkeySupported = "PublicKeyCredential" in window;

	function finish() {
		dispatch({ type: "SUCCEEDED" });
		void navigate(next, { replace: true });
	}

	async function signInWithPassword(values: { email: string; password: string }) {
		dispatch({ type: "SUBMIT_PASSWORD" });
		try {
			const res = await authClient.signIn.email(values);
			if (res.error) {
				dispatch({
					type: "FAILED",
					message: authErrorMessage(res.error, "Sign in failed. Try again."),
				});
				return;
			}
			if (res.data && "twoFactorRedirect" in res.data && res.data.twoFactorRedirect) {
				dispatch({ type: "TWO_FACTOR_REQUIRED" });
				return;
			}
			finish();
		} catch (error) {
			dispatch({ type: "FAILED", message: networkMessage(error) });
		}
	}

	async function signInWithPasskey() {
		dispatch({ type: "SUBMIT_PASSKEY" });
		try {
			const res = await authClient.signIn.passkey();
			if (res?.error) {
				dispatch({
					type: "FAILED",
					message: authErrorMessage(
						res.error,
						"Passkey sign in failed. Try again or use your password.",
					),
				});
				return;
			}
			finish();
		} catch (error) {
			dispatch({ type: "FAILED", message: networkMessage(error) });
		}
	}

	async function verify(input: { method: TwoFactorMethod; code: string; trustDevice: boolean }) {
		dispatch({ type: "SUBMIT_CODE" });
		try {
			const body = { code: input.code, trustDevice: input.trustDevice };
			const res =
				input.method === "totp"
					? await authClient.twoFactor.verifyTotp(body)
					: await authClient.twoFactor.verifyBackupCode(body);
			if (res.error) {
				dispatch({
					type: "FAILED",
					message: authErrorMessage(res.error, "That code did not work. Try again."),
				});
				return;
			}
			finish();
		} catch (error) {
			dispatch({ type: "FAILED", message: networkMessage(error) });
		}
	}

	if (state.step === "done") return null;

	if (state.step === "two-factor") {
		return (
			<TwoFactorForm
				method={state.method}
				busy={state.busy}
				error={state.error}
				onSubmit={verify}
				onSwitchMethod={(method) => dispatch({ type: "SWITCH_METHOD", method })}
				onBack={() => dispatch({ type: "BACK_TO_CREDENTIALS" })}
			/>
		);
	}

	return (
		<CredentialsForm
			busy={state.busy}
			error={state.error ?? notice ?? null}
			passkeySupported={passkeySupported}
			onSubmit={signInWithPassword}
			onPasskey={signInWithPasskey}
			headline={headline}
			subtitle={subtitle}
			sso={sso}
			success={success}
			onEmailCommit={onEmailCommit}
		/>
	);
}
