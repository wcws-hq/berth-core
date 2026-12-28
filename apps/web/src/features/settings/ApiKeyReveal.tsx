import { Key, WarningCircle } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { CopyButton } from "@/ui/copy-button";
import { Input } from "@/ui/input";

/**
 * Shows a freshly created API key exactly once. The server stores only a hash, so there is no way
 * to display it again; the caller drops the value as soon as `onDone` fires. Closing is gated on an
 * explicit acknowledgement so the key is not lost by an accidental click.
 */
export function ApiKeyReveal({
	name,
	value,
	onDone,
}: {
	name: string;
	value: string;
	onDone: () => void;
}) {
	const [stored, setStored] = useState(false);
	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-start gap-2.5 rounded-lg border border-warn/30 bg-warn-soft px-3 py-2.5 text-[13px] text-warn">
				<WarningCircle aria-hidden weight="fill" className="mt-0.5 size-4 shrink-0" />
				<p>
					This is the only time the key for <span className="font-medium">{name}</span> is shown. It
					cannot be recovered later; if it is lost, revoke it and create a new one.
				</p>
			</div>
			<div className="flex items-center gap-2">
				<Key aria-hidden className="size-4 shrink-0 text-faint" />
				<Input
					mono
					readOnly
					aria-label="API key"
					value={value}
					onFocus={(e) => e.currentTarget.select()}
					trailing={<CopyButton value={value} label="Copy API key" />}
				/>
			</div>
			<p className="text-xs text-muted">
				Send it as{" "}
				<code className="num text-fg">Authorization: Bearer {value.slice(0, 10)}...</code> or in the{" "}
				<code className="num text-fg">x-api-key</code> header.
			</p>
			<label
				htmlFor="api-key-stored"
				className="flex cursor-pointer items-center gap-2.5 text-[13px] text-fg"
			>
				<Checkbox
					id="api-key-stored"
					checked={stored}
					onCheckedChange={(c) => setStored(c === true)}
				/>
				I have stored this key somewhere safe
			</label>
			<div className="flex justify-end">
				<Button variant="primary" disabled={!stored} onClick={onDone}>
					Done
				</Button>
			</div>
		</div>
	);
}
