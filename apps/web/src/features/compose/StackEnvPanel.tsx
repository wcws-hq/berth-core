import { FloppyDisk, LockKey, Rocket } from "@phosphor-icons/react";
import { useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiError } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { Textarea } from "@/ui/input";
import { Panel, PanelBody, PanelHeader } from "@/ui/panel";
import { toast } from "@/ui/toast";
import { Tooltip } from "@/ui/tooltip";
import { byteLength, MAX_ENV_BYTES, type StackDetail } from "./compose-model";
import {
	envTooLarge,
	failureMessages,
	maskedLines,
	resultHeadline,
	resultSentences,
	type StackAbilities,
	whyDisabled,
} from "./stack-model";
import { type RedeployOutcome, useStackRedeploy } from "./use-stack-redeploy";

export interface StackEnvPanelProps {
	stack: StackDetail;
	abilities: StackAbilities;
	onRedeployed: (outcome: RedeployOutcome) => void;
}

/**
 * The stack environment as dotenv text. Credential values come back masked; a line left masked keeps
 * the stored value, a line with a new value rotates it.
 */
export function StackEnvPanel({ stack, abilities, onRedeployed }: StackEnvPanelProps) {
	const save = useStackRedeploy(stack.id);
	const [text, setText] = useState(stack.envText);
	const [baseline, setBaseline] = useState(stack.envText);
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [saved, setSaved] = useState<string[] | null>(null);

	// A background refresh replaces the text only when nothing has been typed.
	if (stack.envText !== baseline) {
		setBaseline(stack.envText);
		if (text === baseline) setText(stack.envText);
	}

	const dirty = text !== baseline;
	const tooLarge = envTooLarge(text);
	const masked = maskedLines(text);
	const readOnlyReason = whyDisabled(abilities, "update");
	const redeployReason = whyDisabled(abilities, "redeploy");
	const busy = save.isPending;
	const savingOnly = busy && save.variables?.deploy === false;
	const savingAndDeploying = busy && save.variables?.deploy === true;

	function submit(deploy: boolean) {
		setErrors({});
		setSaved(null);
		save.mutate(
			{ envText: text, prune: false, deploy },
			{
				onSuccess: (outcome) => {
					setText(outcome.stack.envText);
					setBaseline(outcome.stack.envText);
					setSaved(resultSentences(outcome.result));
					toast.success(deploy ? "Environment saved, rolling out" : resultHeadline(outcome.result));
					if (deploy) onRedeployed(outcome);
				},
				onError: (e) => setErrors(failureMessages(apiError(e), "env")),
			},
		);
	}

	return (
		<Panel>
			<PanelHeader
				title="Environment variables"
				description="Fills the variables the compose file refers to. Same format as a .env file."
			/>
			<PanelBody className="flex flex-col gap-4">
				<form
					className="flex flex-col gap-4"
					aria-label="Stack environment"
					onSubmit={(e) => {
						e.preventDefault();
						if (!tooLarge && dirty && !readOnlyReason) submit(false);
					}}
				>
					{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
					<Field
						label="Variables"
						hideLabel
						error={
							errors.envText ??
							(tooLarge
								? `The environment is ${Math.ceil(byteLength(text) / 1024)} KiB. The limit is ${MAX_ENV_BYTES / 1024} KiB.`
								: null)
						}
					>
						<Textarea
							mono
							rows={10}
							spellCheck={false}
							autoCapitalize="none"
							autoCorrect="off"
							autoComplete="off"
							placeholder={"POSTGRES_PASSWORD=\nAPP_URL=https://shop.example.com"}
							value={text}
							disabled={busy || readOnlyReason !== null}
							onChange={(e) => {
								setText(e.target.value);
								setSaved(null);
							}}
						/>
					</Field>
					<p className="flex items-start gap-2 text-xs leading-relaxed text-muted">
						<LockKey aria-hidden className="mt-0.5 size-3.5 shrink-0 text-faint" />
						<span>
							Credentials (passwords, tokens, keys) are stored as environment secrets and shown as{" "}
							<span className="num text-fg">********</span>. Leave the mask to keep the stored
							value, or type a new value to rotate it.
							{masked > 0 ? ` ${masked} ${masked === 1 ? "value is" : "values are"} masked.` : ""}
						</span>
					</p>
					{saved ? (
						<FormAlert tone="success">
							<ul className="flex flex-col gap-0.5">
								{saved.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						</FormAlert>
					) : null}
					<div className="flex flex-wrap items-center justify-end gap-2">
						<Tooltip content={readOnlyReason ?? ""} disabled={readOnlyReason === null}>
							<span>
								<Button
									type="submit"
									variant="outline"
									disabled={!dirty || tooLarge || readOnlyReason !== null || busy}
									loading={savingOnly}
									loadingLabel="Saving"
									leadingIcon={<FloppyDisk className="size-4" />}
								>
									Save
								</Button>
							</span>
						</Tooltip>
						<Tooltip content={redeployReason ?? ""} disabled={redeployReason === null}>
							<span>
								<Button
									type="button"
									variant="primary"
									disabled={tooLarge || redeployReason !== null || busy}
									loading={savingAndDeploying}
									loadingLabel="Saving"
									leadingIcon={<Rocket className="size-4" />}
									onClick={() => submit(true)}
								>
									Save and redeploy
								</Button>
							</span>
						</Tooltip>
					</div>
				</form>
			</PanelBody>
		</Panel>
	);
}
