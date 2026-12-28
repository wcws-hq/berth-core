import { MAX_REDIRECTS } from "@wcws/shared";
import { useId } from "react";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import {
	AddRowButton,
	EmptyHint,
	PathIssues,
	RemoveRowButton,
	SpecField,
	useEditor,
} from "../form-kit";
import { redirectSummary, WWW_REDIRECT_OPTIONS, wwwRedirectNote } from "../routing-model";
import { newRid, removeAt, replaceAt } from "../spec-form";
import type { SectionProps } from "./types";

function SwitchLine({
	label,
	hint,
	checked,
	disabled,
	onChange,
}: {
	label: string;
	hint: string;
	checked: boolean;
	disabled: boolean;
	onChange: (v: boolean) => void;
}) {
	return (
		<div className="flex items-start gap-2.5 text-[13px]">
			<Switch aria-label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
			<span className="min-w-0">
				<span className="font-medium text-fg">{label}</span>
				<span className="block text-xs text-muted">{hint}</span>
			</span>
		</div>
	);
}

export function RedirectsSection({ form, onChange }: SectionProps) {
	const { readOnly, wwwTouched } = useEditor();
	const listId = useId();
	const hosts = [...new Set(form.domains.map((d) => d.host.trim()).filter((h) => h !== ""))];

	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="redirects" />

			<SpecField
				path="wwwRedirect"
				label="www redirect"
				helper={wwwRedirectNote(form.wwwRedirect)}
				className="max-w-xl"
			>
				<Select
					options={WWW_REDIRECT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
					value={form.wwwRedirect}
					disabled={readOnly}
					onValueChange={(v) => {
						const next = WWW_REDIRECT_OPTIONS.find((o) => o.value === v);
						if (!next) return;
						if (wwwTouched) wwwTouched.current = true;
						onChange({ ...form, wwwRedirect: next.value });
					}}
				/>
			</SpecField>

			<div className="flex flex-col gap-4 border-t pt-6">
				<datalist id={listId}>
					{hosts.map((h) => (
						<option key={h} value={h} />
					))}
				</datalist>
				{form.redirects.length === 0 ? (
					<EmptyHint>
						No redirect rules. Add one to send, for example, shop.halloran.supply/old-catalog to
						https://shop.halloran.supply/catalog.
					</EmptyHint>
				) : (
					<ul className="flex flex-col gap-3">
						{form.redirects.map((r, i) => {
							const patch = (change: Partial<typeof r>) =>
								onChange({ ...form, redirects: replaceAt(form.redirects, i, { ...r, ...change }) });
							return (
								<li key={r.rid} className="flex flex-col gap-3 rounded-lg border p-3">
									<div className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1.75rem]">
										<div className="flex min-w-0 flex-col gap-1">
											<Input
												mono
												list={listId}
												aria-label={`Redirect ${i + 1} from host`}
												placeholder="From host (every domain)"
												value={r.fromHost}
												disabled={readOnly}
												autoCapitalize="none"
												spellCheck={false}
												autoComplete="off"
												onChange={(e) => patch({ fromHost: e.target.value })}
											/>
											<PathIssues path={`redirects.${i}.fromHost`} />
										</div>
										<div className="flex min-w-0 flex-col gap-1">
											<Input
												mono
												aria-label={`Redirect ${i + 1} from path`}
												placeholder="From path (whole host), e.g. /old"
												value={r.fromPath}
												disabled={readOnly}
												spellCheck={false}
												autoComplete="off"
												onChange={(e) => patch({ fromPath: e.target.value })}
											/>
											<PathIssues path={`redirects.${i}.fromPath`} />
										</div>
										{readOnly ? null : (
											<RemoveRowButton
												label={`Remove redirect ${i + 1}`}
												onClick={() =>
													onChange({ ...form, redirects: removeAt(form.redirects, i) })
												}
											/>
										)}
									</div>
									<div className="flex min-w-0 flex-col gap-1">
										<Input
											mono
											aria-label={`Redirect ${i + 1} target URL`}
											placeholder="https://shop.halloran.supply/catalog"
											value={r.toUrl}
											disabled={readOnly}
											autoCapitalize="none"
											spellCheck={false}
											autoComplete="off"
											onChange={(e) => patch({ toUrl: e.target.value })}
										/>
										<PathIssues path={`redirects.${i}.toUrl`} />
									</div>
									<div className="grid gap-3 sm:grid-cols-2">
										<SwitchLine
											label="Permanent"
											hint={
												r.permanent
													? "Sends 301. Browsers and search engines remember it."
													: "Sends 302. Treated as temporary."
											}
											checked={r.permanent}
											disabled={readOnly}
											onChange={(permanent) => patch({ permanent })}
										/>
										<SwitchLine
											label="Keep path"
											hint="Append the rest of the request path and the query string to the target."
											checked={r.preservePath}
											disabled={readOnly}
											onChange={(preservePath) => patch({ preservePath })}
										/>
									</div>
									{r.toUrl.trim() !== "" ? (
										<p className="num text-xs text-faint">{redirectSummary(r)}</p>
									) : null}
								</li>
							);
						})}
					</ul>
				)}
				{readOnly ? null : (
					<AddRowButton
						disabled={form.redirects.length >= MAX_REDIRECTS}
						onClick={() =>
							onChange({
								...form,
								redirects: [
									...form.redirects,
									{
										rid: newRid(),
										fromHost: "",
										fromPath: "",
										toUrl: "",
										permanent: true,
										preservePath: false,
									},
								],
							})
						}
					>
						Add redirect
					</AddRowButton>
				)}
				<PathIssues path="redirects" />
			</div>
		</div>
	);
}
