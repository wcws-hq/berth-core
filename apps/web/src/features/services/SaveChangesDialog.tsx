import { useState } from "react";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { DiffList } from "./DiffList";
import type { FieldIssue } from "./issues";
import { PolicyPanel } from "./PolicyPanel";
import type { DiffEntry } from "./spec-diff";
import type { PolicyStatus } from "./use-preflight";

export interface SaveChangesDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	entries: readonly DiffEntry[];
	policy: { status: PolicyStatus; issues: readonly FieldIssue[] };
	saving: boolean;
	error: string | null;
	onSave: (note: string) => void;
	/** Only secret values change: nothing goes into a revision, the values are stored and apply on the next deployment. */
	secretsOnly?: boolean;
}

export function SaveChangesDialog(props: SaveChangesDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ entries, policy, saving, error, onSave, secretsOnly }: SaveChangesDialogProps) {
	const [note, setNote] = useState("");
	const blocked = policy.status === "blocked";
	return (
		<DialogContent
			size="xl"
			title="Review and save"
			description={
				secretsOnly
					? `${entries.length} secret value${entries.length === 1 ? "" : "s"} will be stored now. No new revision is created; the values apply on the next deployment.`
					: `${entries.length} change${entries.length === 1 ? "" : "s"} will be saved as a new immutable revision. Nothing is deployed until you deploy it.`
			}
		>
			<div className="flex flex-col gap-6">
				<DiffList entries={entries} emptyLabel="Nothing has changed." />
				{secretsOnly ? null : (
					<Field
						label="Revision note"
						helper="Optional. Shown in the revision history, up to 280 characters."
					>
						<Input
							value={note}
							maxLength={280}
							placeholder="Raise memory after the checkout spike"
							autoComplete="off"
							onChange={(e) => setNote(e.target.value)}
						/>
					</Field>
				)}
				<PolicyPanel status={policy.status} issues={policy.issues} />
				{error ? (
					<p role="alert" className="text-[13px] text-danger">
						{error}
					</p>
				) : null}
			</div>
			<DialogFooter>
				<DialogClose asChild>
					<Button variant="ghost">Keep editing</Button>
				</DialogClose>
				<Button
					variant="primary"
					loading={saving}
					disabled={blocked || entries.length === 0}
					onClick={() => onSave(note.trim())}
				>
					{secretsOnly ? "Store secrets" : "Save revision"}
				</Button>
			</DialogFooter>
		</DialogContent>
	);
}
