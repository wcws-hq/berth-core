import type { DatabaseLinkPart } from "@wcws/shared";
import { Combobox } from "@/ui/combobox";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { defaultLinkEnv, LINK_PART_OPTIONS, newLinkRow } from "../database-links";
import { AddRowButton, EmptyHint, PathIssues, RemoveRowButton, useEditor } from "../form-kit";
import { removeAt, replaceAt } from "../spec-form";
import { useEnvironmentDatabases } from "../use-environment-databases";
import type { SectionProps } from "./types";

/**
 * Inject a database of this environment into an environment variable. The connection is read on the
 * server when the service is deployed, so the form only ever holds names, never a password.
 */
export function LinkedDatabases({ form, onChange }: SectionProps) {
	const { readOnly, environmentId, pendingDatabases = [] } = useEditor();
	const databases = useEnvironmentDatabases(environmentId);
	const engineOf = new Map([
		...databases.items.map((d) => [d.name, d.engine] as const),
		...pendingDatabases.map((d) => [d.name, d.engine] as const),
	]);

	return (
		<div className="flex flex-col gap-5 border-t pt-8">
			<SectionHeader
				id="databases"
				title="Linked databases"
				help={false}
				description="Inject a database of this environment into an environment variable. The connection is read when the service is deployed and is never stored in the service definition. Links apply at run time, not while building."
			/>
			{form.databaseLinks.length === 0 ? (
				<EmptyHint>
					{databases.isPending
						? "Loading the databases of this environment."
						: databases.items.length === 0
							? "No databases in this environment yet. Create one first, then link it here."
							: "No databases linked. Add one to expose, for example, DATABASE_URL."}
				</EmptyHint>
			) : (
				<div className="flex flex-col gap-2">
					<div
						aria-hidden
						className="eyebrow hidden gap-2 sm:grid sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)_minmax(0,11rem)_1.75rem]"
					>
						<span>Database</span>
						<span>Variable</span>
						<span>Value</span>
						<span />
					</div>
					{form.databaseLinks.map((row, i) => (
						<div key={row.rid} className="flex flex-col gap-1">
							<div className="grid grid-cols-[minmax(0,1fr)_1.75rem] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)_minmax(0,11rem)_1.75rem]">
								<div className="col-span-2 sm:col-span-1">
									{databases.isPending ? (
										<Skeleton className="h-8 w-full" />
									) : (
										<Combobox
											options={[
												...databases.items.map((d) => ({
													value: d.name,
													label: d.name,
													hint: d.engine ?? undefined,
												})),
												...pendingDatabases.map((d) => ({
													value: d.name,
													label: d.name,
													hint: "will be created",
												})),
												...(row.service !== "" && !engineOf.has(row.service)
													? [{ value: row.service, label: row.service, hint: "not found" }]
													: []),
											]}
											value={row.service}
											disabled={readOnly}
											placeholder="Choose a database"
											searchPlaceholder="Search databases"
											emptyLabel="No databases in this environment"
											onValueChange={(service) => {
												const previous = defaultLinkEnv(engineOf.get(row.service));
												const keep = row.env.trim() !== "" && row.env.trim() !== previous;
												onChange({
													...form,
													databaseLinks: replaceAt(form.databaseLinks, i, {
														...row,
														service,
														env: keep ? row.env : defaultLinkEnv(engineOf.get(service)),
													}),
												});
											}}
										/>
									)}
								</div>
								<Input
									mono
									aria-label={`Database link ${i + 1} variable name`}
									placeholder="DATABASE_URL"
									value={row.env}
									disabled={readOnly}
									autoCapitalize="none"
									spellCheck={false}
									wrapperClassName="max-sm:col-start-1 max-sm:row-start-2"
									onChange={(e) =>
										onChange({
											...form,
											databaseLinks: replaceAt(form.databaseLinks, i, {
												...row,
												env: e.target.value,
											}),
										})
									}
								/>
								<div className="max-sm:col-start-1 max-sm:row-start-3">
									<label htmlFor={`link-part-${row.rid}`} className="sr-only">
										{`Database link ${i + 1} value`}
									</label>
									<Select
										id={`link-part-${row.rid}`}
										options={LINK_PART_OPTIONS}
										value={row.part}
										disabled={readOnly}
										onValueChange={(part) =>
											onChange({
												...form,
												databaseLinks: replaceAt(form.databaseLinks, i, {
													...row,
													part: part as DatabaseLinkPart,
												}),
											})
										}
									/>
								</div>
								{readOnly ? null : (
									<span className="max-sm:col-start-2 max-sm:row-start-2">
										<RemoveRowButton
											label={`Remove database link ${i + 1}`}
											onClick={() =>
												onChange({ ...form, databaseLinks: removeAt(form.databaseLinks, i) })
											}
										/>
									</span>
								)}
							</div>
							<PathIssues path={`databaseLinks.${i}.service`} />
							<PathIssues path={`databaseLinks.${i}.env`} />
						</div>
					))}
				</div>
			)}
			{readOnly || (databases.items.length === 0 && form.databaseLinks.length === 0) ? null : (
				<AddRowButton
					onClick={() =>
						onChange({
							...form,
							databaseLinks: [
								...form.databaseLinks,
								newLinkRow(
									databases.items.length === 1 && databases.items[0]
										? databases.items[0]
										: { name: "", engine: null },
									new Set([
										...form.env.map((r) => r.key.trim()),
										...form.secretEnv.map((r) => r.name.trim()),
										...form.databaseLinks.map((r) => r.env.trim()),
									]),
								),
							],
						})
					}
				>
					Add link
				</AddRowButton>
			)}
			<PathIssues path="databaseLinks" />
		</div>
	);
}
