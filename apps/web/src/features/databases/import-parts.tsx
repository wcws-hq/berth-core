import { useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { TIMEOUT_CHOICES, wipeConfirmed } from "./import-model";

export function Fact({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="flex flex-col gap-1">
			<dt className="eyebrow">{label}</dt>
			<dd className="text-[13px] text-fg">{children}</dd>
		</div>
	);
}

/** Step 1 of an import: the heading, the choice between the kinds of source, then what the chosen kind needs. */
export function SourceSection({
	choice,
	children,
}: {
	choice: React.ReactNode;
	children: React.ReactNode;
}) {
	return (
		<section className="flex flex-col gap-4" aria-labelledby="import-source">
			<h2 id="import-source" className="text-[14px] font-medium tracking-tight text-fg">
				1. Source
			</h2>
			{choice}
			{children}
		</section>
	);
}

/** What the operator chose in step 2, as the start calls of both kinds of import take it. */
export interface ImportChoices {
	wipe: boolean;
	safetyBackup: boolean;
	timeoutSec: number;
	confirmDatabaseName?: string;
}

/** Step 2 of an import, whatever the source: empty the target or not, the safety backup, the time limit, start. */
export function ImportOptions({
	databaseName,
	allowed,
	starting,
	onStart,
}: {
	databaseName: string;
	/** Whether this user may start an import at all. */
	allowed: boolean;
	starting: boolean;
	onStart: (choices: ImportChoices) => void;
}) {
	const [wipe, setWipe] = useState(false);
	const [safetyBackup, setSafetyBackup] = useState(true);
	const [typed, setTyped] = useState("");
	const [timeoutSec, setTimeoutSec] = useState(TIMEOUT_CHOICES[0]?.value ?? 3600);
	const confirmed = !wipe || wipeConfirmed(typed, databaseName);

	return (
		<section className="flex flex-col gap-4" aria-labelledby="import-options">
			<h2 id="import-options" className="text-[14px] font-medium tracking-tight text-fg">
				2. Options
			</h2>
			<div className="flex max-w-xl flex-col gap-4">
				<div className="flex items-start gap-3 text-[13px] text-fg">
					<Checkbox
						checked={wipe}
						onCheckedChange={(v) => setWipe(v === true)}
						aria-label="Empty the target first"
					/>
					<span>
						Empty the target first
						<span className="mt-1 block text-xs leading-relaxed text-muted">
							Off by default. Drops everything in this database before the copy. Without it, the
							import stops with an error if a table or key already exists.
						</span>
					</span>
				</div>
				{wipe ? (
					<>
						<div className="flex items-start gap-3 text-[13px] text-fg">
							<Checkbox
								checked={safetyBackup}
								onCheckedChange={(v) => setSafetyBackup(v === true)}
								aria-label="Back up the target first"
							/>
							<span>
								Back up the target first
								<span className="mt-1 block text-xs leading-relaxed text-muted">
									Dumps the target to a volume on the server. The target is emptied only after that
									finished.
								</span>
							</span>
						</div>
						<Field
							label={`Type ${databaseName} to confirm`}
							helper="This permanently removes the current contents of the target database."
						>
							<Input
								mono
								autoComplete="off"
								value={typed}
								onChange={(e) => setTyped(e.target.value)}
							/>
						</Field>
						{!safetyBackup ? (
							<FormAlert tone="warn">
								Without a safety backup there is no way back once the target is emptied.
							</FormAlert>
						) : null}
					</>
				) : null}
				<Field label="Stop after">
					<Select
						options={TIMEOUT_CHOICES.map((t) => ({ value: String(t.value), label: t.label }))}
						value={String(timeoutSec)}
						onValueChange={(v) => setTimeoutSec(Number(v))}
					/>
				</Field>
			</div>
			<div>
				<Button
					variant={wipe ? "danger" : "primary"}
					disabled={!allowed || !confirmed || starting}
					loading={starting}
					onClick={() =>
						onStart({
							wipe,
							safetyBackup,
							timeoutSec,
							...(wipe ? { confirmDatabaseName: typed } : {}),
						})
					}
				>
					{wipe ? "Empty the target and import" : "Start import"}
				</Button>
			</div>
		</section>
	);
}
