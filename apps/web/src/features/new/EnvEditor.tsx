import { LockSimple, LockSimpleOpen, Plus, Trash } from "@phosphor-icons/react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import { Input, Textarea } from "@/ui/input";
import {
	addPastedEnv,
	type EnvIssue,
	type EnvRow,
	newEnvRow,
	renameEnvRow,
	toggleEnvSecret,
} from "./env-input";

const PLACEHOLDER = "DATABASE_URL=postgres://...\nSTRIPE_SECRET_KEY=sk_live_...\nLOG_LEVEL=info";

function summary(added: number, updated: number, secrets: number): string {
	const parts: string[] = [];
	if (added > 0) parts.push(`Added ${added} ${added === 1 ? "variable" : "variables"}`);
	if (updated > 0) parts.push(`Updated ${updated}`);
	if (parts.length === 0) return "";
	const lead = parts.join(". ");
	return secrets > 0
		? `${lead}. ${secrets} will be kept as ${secrets === 1 ? "a secret" : "secrets"}.`
		: `${lead}.`;
}

/**
 * Environment variables for the guided flow: a big box that takes a whole .env file or KEY=value lines, and
 * the list it fills. A name that looks sensitive (SECRET, KEY, TOKEN, PASSWORD) is locked automatically, which
 * means Berth stores it as an encrypted secret; the lock can be flipped on any row. Locked values are never
 * shown again after they are typed.
 */
export function EnvEditor({
	rows,
	onChange,
	issues,
	disabled,
}: {
	rows: readonly EnvRow[];
	onChange: (rows: EnvRow[]) => void;
	issues: readonly EnvIssue[];
	disabled?: boolean;
}) {
	const [text, setText] = useState("");
	const [note, setNote] = useState<{ message: string; problems: string[] } | null>(null);

	function absorb(source: string): boolean {
		const result = addPastedEnv(rows, source);
		if (result.added + result.updated === 0 && result.problems.length === 0) return false;
		const known = new Set(rows.map((r) => r.rid));
		const secrets = result.rows.filter((r) => !known.has(r.rid) && r.secret).length;
		onChange(result.rows);
		setNote({ message: summary(result.added, result.updated, secrets), problems: result.problems });
		return true;
	}

	const issueFor = (rid: string, field: EnvIssue["field"]): string | undefined =>
		issues.find((i) => i.rid === rid && i.field === field)?.message;

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-col gap-2">
				<Textarea
					mono
					rows={4}
					aria-label="Paste a .env file or KEY=value lines"
					placeholder={PLACEHOLDER}
					value={text}
					disabled={disabled}
					spellCheck={false}
					autoCapitalize="none"
					autoComplete="off"
					onChange={(e) => setText(e.target.value)}
					onPaste={(e) => {
						const pasted = e.clipboardData.getData("text");
						if (absorb(pasted)) {
							e.preventDefault();
							setText("");
						}
					}}
				/>
				<div className="flex flex-wrap items-center gap-3">
					<Button
						size="sm"
						variant="outline"
						disabled={disabled || text.trim() === ""}
						onClick={() => {
							if (absorb(text)) setText("");
						}}
					>
						Add these variables
					</Button>
					<p role="status" className="text-xs text-muted">
						{note?.message ?? "Paste a whole .env file, or one KEY=value per line."}
					</p>
				</div>
				{note && note.problems.length > 0 ? (
					<ul className="flex flex-col gap-0.5 text-xs text-warn">
						{note.problems.map((p) => (
							<li key={p}>{p}</li>
						))}
					</ul>
				) : null}
			</div>

			{rows.length > 0 ? (
				<ul className="flex flex-col gap-2.5">
					{rows.map((row, i) => {
						const keyIssue = issueFor(row.rid, "key");
						const valueIssue = issueFor(row.rid, "value");
						return (
							<li key={row.rid} className="flex flex-col gap-1">
								<div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_auto_auto]">
									<Input
										mono
										aria-label={`Variable ${i + 1} name`}
										placeholder="NAME"
										value={row.key}
										invalid={keyIssue !== undefined}
										disabled={disabled}
										autoCapitalize="none"
										spellCheck={false}
										autoComplete="off"
										wrapperClassName="col-span-3 sm:col-span-1"
										onChange={(e) =>
											onChange(
												rows.map((r) => (r.rid === row.rid ? renameEnvRow(r, e.target.value) : r)),
											)
										}
									/>
									<Input
										mono
										aria-label={`Variable ${i + 1} value`}
										type={row.secret ? "password" : "text"}
										placeholder={row.secret ? "Hidden once saved" : "value"}
										value={row.value}
										invalid={valueIssue !== undefined}
										disabled={disabled}
										spellCheck={false}
										autoComplete="off"
										wrapperClassName="col-span-1"
										onChange={(e) =>
											onChange(
												rows.map((r) => (r.rid === row.rid ? { ...r, value: e.target.value } : r)),
											)
										}
									/>
									<IconButton
										label={
											row.secret
												? `${row.key || "This value"} is a secret. Turn off to store it as plain text`
												: `Keep ${row.key || "this value"} as a secret`
										}
										aria-pressed={row.secret}
										icon={row.secret ? <LockSimple weight="fill" /> : <LockSimpleOpen />}
										className={cn(row.secret && "text-accent")}
										disabled={disabled}
										onClick={() =>
											onChange(rows.map((r) => (r.rid === row.rid ? toggleEnvSecret(r) : r)))
										}
									/>
									<IconButton
										label={`Remove variable ${i + 1}`}
										icon={<Trash />}
										disabled={disabled}
										className="hover:text-danger"
										onClick={() => onChange(rows.filter((r) => r.rid !== row.rid))}
									/>
								</div>
								{keyIssue || valueIssue ? (
									<p role="alert" className="text-xs text-danger">
										{keyIssue ?? valueIssue}
									</p>
								) : null}
							</li>
						);
					})}
				</ul>
			) : null}

			<Button
				size="sm"
				variant="ghost"
				className="w-fit"
				disabled={disabled}
				leadingIcon={<Plus aria-hidden className="size-3.5" weight="bold" />}
				onClick={() => onChange([...rows, newEnvRow()])}
			>
				Add a variable
			</Button>
		</div>
	);
}
