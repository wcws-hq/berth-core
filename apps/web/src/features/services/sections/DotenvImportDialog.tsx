import { useMemo, useState } from "react";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Textarea } from "@/ui/input";
import { type DotenvEntry, parseDotenv } from "../env-parser";

export interface DotenvImportDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	existingKeys: ReadonlySet<string>;
	onImport: (entries: DotenvEntry[]) => void;
}

export function DotenvImportDialog(props: DotenvImportDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange, existingKeys, onImport }: DotenvImportDialogProps) {
	const [text, setText] = useState("");
	const parsed = useMemo(() => parseDotenv(text), [text]);
	const replaced = parsed.entries.filter((e) => existingKeys.has(e.key)).length;
	const count = parsed.entries.length;

	return (
		<DialogContent
			size="lg"
			title="Paste a .env file"
			description="Lines like KEY=value. Quoted values, export prefixes and comments are understood. Values are imported as plain variables; move anything sensitive into a secret."
		>
			<div className="flex flex-col gap-4">
				<Textarea
					mono
					rows={10}
					autoFocus
					value={text}
					spellCheck={false}
					aria-label=".env contents"
					placeholder={"NODE_ENV=production\nLOG_LEVEL=info\nPORT=8080"}
					onChange={(e) => setText(e.target.value)}
				/>
				{text.trim() === "" ? null : (
					<div className="flex flex-col gap-1.5 text-xs" aria-live="polite">
						<p className="text-muted">
							<span className="num text-fg">{count}</span> variable{count === 1 ? "" : "s"} found
							{replaced > 0 ? (
								<>
									, <span className="num text-warn">{replaced}</span> will replace existing values
								</>
							) : null}
							.
						</p>
						{parsed.duplicates.length > 0 ? (
							<p className="text-warn">
								Repeated keys use their last value: {parsed.duplicates.join(", ")}.
							</p>
						) : null}
						{parsed.problems.slice(0, 5).map((p) => (
							<p key={`${p.line}:${p.message}`} className="text-danger">
								Line <span className="num">{p.line}</span>: {p.message}
							</p>
						))}
						{parsed.problems.length > 5 ? (
							<p className="text-danger">and {parsed.problems.length - 5} more lines skipped.</p>
						) : null}
					</div>
				)}
			</div>
			<DialogFooter>
				<DialogClose asChild>
					<Button variant="ghost">Cancel</Button>
				</DialogClose>
				<Button
					variant="primary"
					disabled={count === 0}
					onClick={() => {
						onImport(parsed.entries);
						onOpenChange(false);
					}}
				>
					Import {count > 0 ? count : ""} variable{count === 1 ? "" : "s"}
				</Button>
			</DialogFooter>
		</DialogContent>
	);
}
