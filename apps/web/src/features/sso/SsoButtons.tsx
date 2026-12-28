import { IdentificationCard } from "@phosphor-icons/react";
import { Button } from "@/ui/button";
import { ssoStartUrl } from "./sso-model";

export interface SsoProviderButton {
	id: string;
	name: string;
}

/**
 * One button per enabled provider. Each is a plain link to the API: the provider redirects the browser, so a
 * full navigation is the point, not a fetch.
 */
export function SsoButtons({
	providers,
	next,
}: {
	providers: readonly SsoProviderButton[];
	next: string;
}) {
	if (providers.length === 0) return null;
	return (
		<fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
			<legend className="sr-only">Single sign-on</legend>
			{providers.map((p) => (
				<Button
					key={p.id}
					asChild
					variant="outline"
					size="lg"
					className="w-full"
					leadingIcon={<IdentificationCard className="size-[18px]" />}
				>
					<a href={ssoStartUrl(p.id, next)}>Continue with {p.name}</a>
				</Button>
			))}
		</fieldset>
	);
}
