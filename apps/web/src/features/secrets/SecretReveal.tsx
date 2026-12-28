import { SecretField } from "@/ui/secret-field";
import { REVEAL_AUTO_HIDE_MS } from "./secret-model";

export interface SecretRevealProps {
	name: string;
	/** Called on every reveal (each one is audited server-side) and never before the click. */
	onReveal: () => Promise<string>;
}

/**
 * Masked value with a reveal button. The plain value lives only in this component's state, is
 * revealed one character at a time and masked again after 15 seconds.
 */
export function SecretReveal({ name, onReveal }: SecretRevealProps) {
	return (
		<SecretField
			label={`Value of ${name}`}
			onReveal={onReveal}
			autoHideMs={REVEAL_AUTO_HIDE_MS}
			maskLength={20}
		/>
	);
}
