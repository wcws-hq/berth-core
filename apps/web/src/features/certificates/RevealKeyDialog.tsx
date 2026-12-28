import { EyeSlash, LockKey, ShieldWarning } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useEffect } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { CopyButton } from "@/ui/copy-button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";

const KEY_AUTO_HIDE_MS = 30_000;

export interface RevealKeyDialogProps {
	/** The certificate to reveal, or null while closed. */
	certificate: { id: string; name: string } | null;
	onOpenChange: (open: boolean) => void;
}

export function RevealKeyDialog({ certificate, onOpenChange }: RevealKeyDialogProps) {
	return (
		<Dialog open={certificate !== null} onOpenChange={onOpenChange}>
			{certificate ? <Body certificate={certificate} /> : null}
		</Dialog>
	);
}

function Body({ certificate }: { certificate: { id: string; name: string } }) {
	const trpc = useTRPC();
	const reveal = useMutation(trpc.certificate.revealKey.mutationOptions());
	const key = reveal.data?.privateKeyPem ?? null;
	const { reset } = reveal;

	// The key lives only in this mutation's result: hide it after a while and drop it on close.
	useEffect(() => {
		if (key === null) return;
		const t = window.setTimeout(reset, KEY_AUTO_HIDE_MS);
		return () => window.clearTimeout(t);
	}, [key, reset]);
	useEffect(() => reset, [reset]);

	return (
		<DialogContent
			size="lg"
			title={`Private key of ${certificate.name}`}
			description="Anyone holding this key can impersonate the domains in the certificate."
		>
			<div className="flex flex-col gap-4">
				<div className="flex items-start gap-2.5 rounded-lg border border-warn/30 bg-warn-soft/30 px-3 py-2.5 text-xs leading-relaxed text-muted">
					<ShieldWarning aria-hidden className="mt-0.5 size-4 shrink-0 text-warn" />
					<p>
						Revealing a key is recorded in the audit log with your name, the time and the
						certificate. The key is hidden again after 30 seconds and is never stored in the
						browser.
					</p>
				</div>
				{reveal.isError ? <FormAlert>{apiError(reveal.error).message}</FormAlert> : null}
				{key !== null ? (
					<div className="relative rounded-md border border-accent-line bg-surface-1">
						<pre className="num max-h-64 overflow-auto px-3 py-2.5 pr-12 text-[12px] leading-[1.4] whitespace-pre-wrap break-all text-fg">
							{key}
						</pre>
						<div className="absolute top-1 right-1">
							<CopyButton value={key} label="Copy private key" />
						</div>
					</div>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Close</Button>
					</DialogClose>
					{key !== null ? (
						<Button variant="outline" leadingIcon={<EyeSlash className="size-4" />} onClick={reset}>
							Hide key
						</Button>
					) : (
						<Button
							variant="primary"
							leadingIcon={<LockKey className="size-4" />}
							loading={reveal.isPending}
							loadingLabel="Revealing"
							onClick={() => reveal.mutate({ id: certificate.id })}
						>
							Reveal private key
						</Button>
					)}
				</DialogFooter>
			</div>
		</DialogContent>
	);
}
