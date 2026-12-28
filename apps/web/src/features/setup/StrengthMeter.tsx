import { cn } from "@/lib/cn";
import { passwordStrength } from "./password";

const TONE = ["bg-danger", "bg-danger", "bg-warn", "bg-accent/70", "bg-accent"] as const;

/** Four segments plus a label; announces itself politely so it does not interrupt typing. */
export function StrengthMeter({ password }: { password: string }) {
	if (password === "") return null;
	const { level, label, hints } = passwordStrength(password);
	return (
		<div className="flex flex-col gap-1.5" data-testid="strength-meter">
			<div className="flex items-center gap-3">
				<div className="flex flex-1 gap-1" aria-hidden>
					{[1, 2, 3, 4].map((seg) => (
						<span
							key={seg}
							className={cn(
								"h-1 flex-1 rounded-full transition-colors duration-200",
								seg <= level ? TONE[level] : "bg-white/10",
							)}
						/>
					))}
				</div>
				<span className="num w-16 text-right text-xs text-muted" aria-live="polite">
					{label}
				</span>
			</div>
			{hints[0] ? <p className="text-xs text-faint">{hints[0]}</p> : null}
		</div>
	);
}
