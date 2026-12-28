import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { manifestFormAction, validateOrganizationLogin } from "./github-app-model";

/**
 * The one click path: Berth asks the API for a manifest, then posts it to GitHub with an ordinary form
 * submit. GitHub creates the app, comes back to Berth, then asks which repositories to install it on.
 */
export function GithubAppPanel() {
	const trpc = useTRPC();
	const [organization, setOrganization] = useState("");
	const [fieldError, setFieldError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const formRef = useRef<HTMLFormElement>(null);
	const apps = useQuery(trpc.githubApp.list.queryOptions());

	const start = useMutation(
		trpc.githubApp.startManifest.mutationOptions({ onError: (e) => setError(apiError(e).message) }),
	);
	const reuse = useMutation(
		trpc.githubApp.installUrl.mutationOptions({
			onSuccess: ({ url }) => window.location.assign(url),
			onError: (e) => setError(apiError(e).message),
		}),
	);

	const posting = start.data;
	useEffect(() => {
		if (posting) formRef.current?.submit();
	}, [posting]);

	function submit(e: FormEvent) {
		e.preventDefault();
		const invalid = validateOrganizationLogin(organization);
		setFieldError(invalid);
		setError(null);
		if (invalid) return;
		const login = organization.trim();
		start.mutate(login === "" ? {} : { organization: login });
	}

	const existing = apps.data?.items ?? [];
	const busy = start.isPending || reuse.isPending || posting !== undefined;
	return (
		<div className="flex flex-col gap-4">
			{error ? <FormAlert>{error}</FormAlert> : null}
			<form onSubmit={submit} noValidate className="flex flex-col gap-4" aria-label="GitHub App">
				<p className="text-[13px] leading-relaxed text-muted">
					Berth creates a GitHub App for you, you choose which repositories it can read, and pushes
					reach Berth without any webhook setup. The app only asks for read access to code, metadata
					and pull requests.
				</p>
				<Field
					label="Organization"
					error={fieldError}
					helper="Optional. Enter an organization login to create the app there instead of under your own account."
				>
					<Input
						mono
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
						placeholder="acme-inc"
						value={organization}
						disabled={busy}
						onChange={(e) => setOrganization(e.target.value)}
					/>
				</Field>
				<p className="text-xs leading-relaxed text-faint">
					GitHub.com only. GitHub must be able to reach this Berth address over https.
				</p>
				<div>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Opening GitHub">
						Continue to GitHub
					</Button>
				</div>
			</form>
			{existing.length > 0 ? (
				<div className="flex flex-col gap-2 border-t border-line pt-4">
					<span className="text-xs font-medium text-muted">Apps Berth already created</span>
					<ul className="flex flex-col gap-2">
						{existing.map((a) => (
							<li key={a.id} className="flex items-center justify-between gap-3 text-[13px]">
								<span className="min-w-0 truncate text-fg">{a.name}</span>
								<Button
									size="sm"
									variant="ghost"
									disabled={busy}
									onClick={() => reuse.mutate({ githubAppId: a.id })}
								>
									Install on another account
								</Button>
							</li>
						))}
					</ul>
				</div>
			) : null}
			<p className="text-xs leading-relaxed text-faint">
				Deleting a provider in Berth removes only the connection. The app itself stays on GitHub
				until you delete it in your GitHub settings.
			</p>
			{posting ? (
				<form
					ref={formRef}
					method="post"
					action={manifestFormAction(posting.postUrl, posting.state)}
					aria-hidden
					hidden
				>
					<input type="hidden" name="manifest" value={posting.manifest} />
				</form>
			) : null}
		</div>
	);
}
