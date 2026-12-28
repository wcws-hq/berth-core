import { SettingsBlock } from "@/features/org/shared-ui";
import { LinkedAccountsBlock } from "./LinkedAccountsSection";
import { PasskeysSection } from "./PasskeysSection";
import { PasswordSection } from "./PasswordSection";
import { ProfileSection } from "./ProfileSection";
import { SessionsSection } from "./SessionsSection";
import { TwoFactorSection } from "./TwoFactorSection";

/** Everything about the signed-in person, independent of the active organization. */
export function SecurityPage() {
	return (
		<>
			<SettingsBlock title="Profile" description="How you appear to other members.">
				<ProfileSection />
			</SettingsBlock>
			<SettingsBlock title="Password" description="Changing it signs out every other session.">
				<PasswordSection />
			</SettingsBlock>
			<SettingsBlock
				title="Two-factor authentication"
				description="An authenticator app code, asked after your password."
			>
				<TwoFactorSection />
			</SettingsBlock>
			<SettingsBlock
				title="Passkeys"
				description="Sign in with a device you own instead of typing a password."
			>
				<PasskeysSection />
			</SettingsBlock>
			<LinkedAccountsBlock />
			<SettingsBlock
				title="Active sessions"
				description="Browsers and devices currently signed in as you."
			>
				<SessionsSection />
			</SettingsBlock>
		</>
	);
}
