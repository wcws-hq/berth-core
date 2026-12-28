import { Database, X } from "@phosphor-icons/react";
import { ENGINE_LABEL, type EngineId } from "@/features/databases/database-model";
import { defaultLinkEnv } from "@/features/services/database-links";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input } from "@/ui/input";
import { Segmented } from "@/ui/segmented";
import {
	DATABASE_ENGINES,
	type DatabaseChoice,
	type GuidedProblems,
	newDatabaseChoice,
	suggestDatabaseName,
} from "./guided-model";

type EngineOrNone = "none" | EngineId;

/**
 * "Add a database" for the app flow: none, or one of the five engines. Choosing an engine creates a small
 * database in the same step and hands the app its address through one variable, DATABASE_URL by default.
 * A database that already exists (reached from a database page) is shown as a chip that can be removed.
 */
export function DatabasePicker({
	choice,
	onChange,
	appName,
	problems,
	disabled,
}: {
	choice: DatabaseChoice;
	onChange: (next: DatabaseChoice) => void;
	appName: string;
	problems: Pick<GuidedProblems, "database" | "linkEnv">;
	disabled?: boolean;
}) {
	if (choice.kind === "existing") {
		return (
			<div className="flex flex-col gap-3">
				<div className="flex items-center gap-3 rounded-lg border border-line-strong bg-surface-1 px-3 py-2.5">
					<Database aria-hidden className="size-4 shrink-0 text-accent" />
					<p className="min-w-0 flex-1 truncate text-[13px] text-fg">
						Connected to <span className="font-medium">{choice.name}</span>{" "}
						<span className="text-muted">({ENGINE_LABEL[choice.engine]})</span>
					</p>
					<IconButton
						label="Do not connect a database"
						icon={<X />}
						size="sm"
						disabled={disabled}
						onClick={() => onChange({ kind: "none" })}
					/>
				</div>
				<LinkEnvField
					value={choice.linkEnv ?? defaultLinkEnv(choice.engine)}
					error={problems.linkEnv}
					disabled={disabled}
					onChange={(linkEnv) => onChange({ ...choice, linkEnv })}
				/>
			</div>
		);
	}

	const value: EngineOrNone = choice.kind === "none" ? "none" : choice.engine;
	return (
		<div className="flex flex-col gap-4">
			<Segmented<EngineOrNone>
				label="Database"
				value={value}
				disabled={disabled}
				onValueChange={(next) =>
					onChange(next === "none" ? { kind: "none" } : newDatabaseChoice(next))
				}
				options={[
					{ value: "none", label: "None" },
					...DATABASE_ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] })),
				]}
			/>
			{choice.kind === "new" ? (
				<>
					<p className="max-w-[60ch] text-xs text-muted">
						We create a small {ENGINE_LABEL[choice.engine]} database next to your app and give your
						app its address in one variable.
					</p>
					<div className="grid gap-4 sm:grid-cols-2">
						<Field label="Database name" error={problems.database ?? null}>
							<Input
								mono
								value={choice.name ?? suggestDatabaseName(appName)}
								disabled={disabled}
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								onChange={(e) => onChange({ ...choice, name: e.target.value })}
							/>
						</Field>
						<LinkEnvField
							value={choice.linkEnv ?? defaultLinkEnv(choice.engine)}
							error={problems.linkEnv}
							disabled={disabled}
							onChange={(linkEnv) => onChange({ ...choice, linkEnv })}
						/>
					</div>
				</>
			) : null}
		</div>
	);
}

function LinkEnvField({
	value,
	error,
	disabled,
	onChange,
}: {
	value: string;
	error: string | undefined;
	disabled: boolean | undefined;
	onChange: (value: string) => void;
}) {
	return (
		<Field
			label="Variable your app reads"
			error={error ?? null}
			helper="The name your code uses to find the database."
		>
			<Input
				mono
				value={value}
				disabled={disabled}
				autoComplete="off"
				autoCapitalize="none"
				spellCheck={false}
				onChange={(e) => onChange(e.target.value)}
			/>
		</Field>
	);
}
