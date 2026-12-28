import { MAX_BASIC_AUTH_USERS } from "@wcws/shared";
import { Input } from "@/ui/input";
import { SectionHeader } from "@/ui/section-header";
import {
	AddRowButton,
	EmptyHint,
	PathIssues,
	RemoveRowButton,
	useEditor,
	useIssues,
} from "../form-kit";
import { errorsOnly, issuesAt } from "../issues";
import { resolveSecretRefs } from "../secret-refs";
import { newRid, removeAt, replaceAt } from "../spec-form";
import { PasswordCell } from "./PasswordCell";
import type { SectionProps } from "./types";

export function BasicAuthSection({ form, onChange }: SectionProps) {
	const { readOnly, serviceName, canCreateSecret } = useEditor();
	const issues = useIssues();
	// shows the secret name each new user will be stored under, before anything is saved
	const resolved = resolveSecretRefs(form, serviceName).basicAuth;

	return (
		<div className="flex flex-col gap-5">
			<SectionHeader id="basicAuth" />
			{form.basicAuth.length === 0 ? (
				<EmptyHint>
					No users, so the service is open to anyone who reaches its domains. Add a user, for
					example ops-readonly, to put a login in front of it.
				</EmptyHint>
			) : (
				<div className="flex flex-col gap-4">
					{form.basicAuth.map((u, i) => {
						const bad =
							errorsOnly([
								...issuesAt(issues, `basicAuth.users.${i}.username`),
								...issuesAt(issues, `basicAuth.users.${i}.secretName`),
							]).length > 0;
						const secretName = resolved[i]?.secretName ?? u.secretName;
						return (
							<div
								key={u.rid}
								className="flex flex-col gap-2 border-t pt-4 first:border-t-0 first:pt-0"
							>
								<div className="grid grid-cols-[minmax(0,1fr)_1.75rem] items-start gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_1.75rem]">
									<Input
										mono
										aria-label={`User ${i + 1} name`}
										placeholder="ops-readonly"
										value={u.username}
										invalid={bad}
										disabled={readOnly}
										autoCapitalize="none"
										spellCheck={false}
										autoComplete="off"
										wrapperClassName="max-sm:col-start-1 max-sm:row-start-1"
										onChange={(e) =>
											onChange({
												...form,
												basicAuth: replaceAt(form.basicAuth, i, { ...u, username: e.target.value }),
											})
										}
									/>
									<div className="min-w-0 max-sm:col-span-2 max-sm:row-start-2">
										<PasswordCell
											label={`User ${i + 1} password`}
											value={u.password}
											stored={u.stored}
											secretName={secretName}
											disabled={readOnly || !canCreateSecret}
											onChange={(password) =>
												onChange({
													...form,
													basicAuth: replaceAt(form.basicAuth, i, { ...u, password }),
												})
											}
										/>
									</div>
									{readOnly ? null : (
										<span className="max-sm:col-start-2 max-sm:row-start-1">
											<RemoveRowButton
												label={`Remove user ${i + 1}`}
												onClick={() =>
													onChange({ ...form, basicAuth: removeAt(form.basicAuth, i) })
												}
											/>
										</span>
									)}
								</div>
								<PathIssues path={`basicAuth.users.${i}.username`} />
								<PathIssues path={`basicAuth.users.${i}.password`} />
								<PathIssues path={`basicAuth.users.${i}.secretName`} />
							</div>
						);
					})}
				</div>
			)}
			{readOnly ? null : (
				<AddRowButton
					disabled={form.basicAuth.length >= MAX_BASIC_AUTH_USERS}
					onClick={() =>
						onChange({
							...form,
							basicAuth: [
								...form.basicAuth,
								{ rid: newRid(), username: "", secretName: "", password: "", stored: false },
							],
						})
					}
				>
					Add user
				</AddRowButton>
			)}
			{!readOnly && !canCreateSecret && form.basicAuth.some((u) => !u.stored) ? (
				<p className="text-xs text-warn">
					Storing a password needs the secret:create permission. Ask an organization admin.
				</p>
			) : null}
			<PathIssues path="basicAuth" />
			<PathIssues path="basicAuth.users" />
		</div>
	);
}
