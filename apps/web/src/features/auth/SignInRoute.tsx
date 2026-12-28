import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { safeNext } from "@/auth/guard";
import { useBranding } from "@/features/branding/use-branding";
import { SsoButtons } from "@/features/sso/SsoButtons";
import { ssoErrorMessage } from "@/features/sso/sso-model";
import { useTRPC } from "@/lib/trpc";
import { SignInPage } from "./SignInPage";

/**
 * The sign-in page with what the instance adds to it: the branded wording, a button per single sign-on provider and the
 * reason a single sign-on attempt just failed. The page itself stays free of data fetching.
 */
export function SignInRoute() {
	const trpc = useTRPC();
	const [params] = useSearchParams();
	const branding = useBranding();
	// Without an email only this instance's own providers are listed; once an address is typed, the ones that accept it join.
	const [email, setEmail] = useState<string | null>(null);
	const providers = useQuery({
		...trpc.sso.providers.queryOptions(email === null ? undefined : { email }),
		staleTime: 60_000,
		retry: 1,
		placeholderData: keepPreviousData,
	});
	const next = safeNext(params.get("next"));
	return (
		<SignInPage
			success={
				params.get("reset") === "done"
					? "Your password was changed. Sign in with the new one."
					: null
			}
			headline={branding.loginHeadline}
			subtitle={branding.loginSubtitle}
			notice={ssoErrorMessage(params.get("sso_error"))}
			sso={<SsoButtons providers={providers.data?.providers ?? []} next={next} />}
			onEmailCommit={setEmail}
		/>
	);
}
