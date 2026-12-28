import { ArrowsClockwise, Info, Plus, X } from "@phosphor-icons/react";
import { useId } from "react";
import { Link } from "react-router";
import { useCan } from "@/features/org/use-me";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { CopyButton } from "@/ui/copy-button";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input } from "@/ui/input";
import { PasswordInput } from "@/ui/password-input";
import { Select } from "@/ui/select";
import {
	type ChannelDto,
	type ChannelFormErrors,
	type ChannelFormValues,
	credentialsToReenter,
	ENCRYPTION_OPTIONS,
	type Encryption,
	generateWebhookSecret,
	isSelfHostedKind,
	MAX_RECIPIENTS,
	portForEncryption,
	WEBHOOK_SIGNATURE_NOTE,
} from "./notification-model";
import { useAllowPrivateNotificationTargets } from "./use-notification-data";

export interface ChannelFieldsProps {
	values: ChannelFormValues;
	errors: ChannelFormErrors;
	disabled: boolean;
	/** Present when editing: credentials are then optional and the stored ones are never shown. */
	channel: ChannelDto | undefined;
	set: <K extends keyof ChannelFormValues>(key: K, value: ChannelFormValues[K]) => void;
}

const KEEP = "Leave empty to keep the stored value.";
const NO_AUTOFILL = {
	autoComplete: "off",
	autoCapitalize: "none",
	spellCheck: false,
} as const;

/** Helper under a credential input: what happens when it stays empty. */
function credentialHelper(
	editing: boolean,
	held: boolean,
	reenter: boolean,
	fallback?: string,
): string | undefined {
	if (editing && held) {
		return reenter ? "Required because the host changed. The stored value cannot follow it." : KEEP;
	}
	return fallback;
}

function PrivateTargetNotice({ kind }: { kind: ChannelFormValues["kind"] }) {
	const can = useCan();
	const allowed = useAllowPrivateNotificationTargets();
	if (!isSelfHostedKind(kind)) return null;
	const policyLink = can("settings:read") ? (
		<Link to="/settings/policy" className="text-accent underline-offset-4 hover:underline">
			Policy settings
		</Link>
	) : (
		"the organization policy"
	);
	return (
		<div
			className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed ${
				allowed === false
					? "border-warn/30 bg-warn-soft text-warn"
					: "border-line-strong text-muted"
			}`}
		>
			<Info aria-hidden className="mt-0.5 size-4 shrink-0" />
			<p>
				{allowed === true ? (
					<>
						Servers on localhost and your LAN are allowed by the organization policy. Link-local and
						cloud metadata addresses stay blocked.
					</>
				) : allowed === false ? (
					<>
						By default this channel can only reach public https addresses. To use a server on
						localhost or your LAN, or a plain http address, turn on "Allow private notification
						targets" in {policyLink}. Saving is refused until then.
					</>
				) : (
					<>
						Servers on localhost or your LAN, and plain http addresses, need "Allow private
						notification targets" turned on in {policyLink}.
					</>
				)}
			</p>
		</div>
	);
}

function Recipients({ values, errors, disabled, set }: ChannelFieldsProps) {
	const rows = values.recipients;
	const update = (index: number, value: string) =>
		set(
			"recipients",
			rows.map((r, i) => (i === index ? value : r)),
		);
	return (
		<Field
			label="Recipients"
			required
			error={errors.recipients ?? null}
			helper={`Up to ${MAX_RECIPIENTS} addresses.`}
		>
			<div className="flex flex-col gap-2">
				{rows.map((row, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: rows are positional inputs with no identity
					<div key={index} className="flex items-center gap-1.5">
						<Input
							type="email"
							{...NO_AUTOFILL}
							aria-label={`Recipient ${index + 1}`}
							placeholder="ops@example.com"
							value={row}
							disabled={disabled}
							onChange={(e) => update(index, e.target.value)}
						/>
						<IconButton
							label={`Remove recipient ${index + 1}`}
							icon={<X />}
							size="sm"
							disabled={disabled || rows.length === 1}
							onClick={() =>
								set(
									"recipients",
									rows.filter((_, i) => i !== index),
								)
							}
						/>
					</div>
				))}
				<div>
					<Button
						size="sm"
						variant="ghost"
						leadingIcon={<Plus className="size-4" />}
						disabled={disabled || rows.length >= MAX_RECIPIENTS}
						onClick={() => set("recipients", [...rows, ""])}
					>
						Add recipient
					</Button>
				</div>
			</div>
		</Field>
	);
}

function EmailFields(props: ChannelFieldsProps) {
	const { values, errors, disabled, channel, set } = props;
	const editing = channel !== undefined;
	const insecureId = useId();
	const clearId = useId();
	const heldPassword = channel?.credentials.includes("password") ?? false;
	const reenter = credentialsToReenter(values, channel).includes("password");
	const none = values.encryption === "none";
	return (
		<>
			<div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_7rem]">
				<Field label="SMTP host" required error={errors.host ?? null}>
					<Input
						mono
						{...NO_AUTOFILL}
						placeholder="smtp.example.com"
						value={values.host}
						disabled={disabled}
						onChange={(e) => set("host", e.target.value)}
					/>
				</Field>
				<Field label="Port" required error={errors.port ?? null}>
					<Input
						mono
						inputMode="numeric"
						{...NO_AUTOFILL}
						value={values.port}
						disabled={disabled}
						onChange={(e) => set("port", e.target.value)}
					/>
				</Field>
			</div>
			<Field
				label="Encryption"
				helper="STARTTLS upgrades a plain connection (usually port 587). TLS is encrypted from the start (usually port 465)."
			>
				<Select
					options={ENCRYPTION_OPTIONS}
					value={values.encryption}
					disabled={disabled}
					onValueChange={(next) => {
						const encryption = next as Encryption;
						set("encryption", encryption);
						set("port", portForEncryption(values.port, encryption));
						if (encryption === "none") {
							set("password", "");
							set("clearPassword", false);
						} else {
							set("allowInsecure", false);
						}
					}}
				/>
			</Field>
			{none ? (
				<div className="flex flex-col gap-2 rounded-lg border border-warn/30 bg-warn-soft px-3 py-2.5">
					<div className="flex items-start gap-2.5">
						<Checkbox
							id={insecureId}
							checked={values.allowInsecure}
							disabled={disabled}
							onCheckedChange={(checked) => set("allowInsecure", checked === true)}
						/>
						<label htmlFor={insecureId} className="text-[13px] leading-5 text-fg">
							Send without encryption
							<span className="block text-xs text-muted">
								Mail and its content cross the network in the clear. A password is never sent this
								way, so this channel cannot use one.
							</span>
						</label>
					</div>
					{errors.allowInsecure ? (
						<p role="alert" className="text-xs text-danger">
							{errors.allowInsecure}
						</p>
					) : null}
					{heldPassword ? (
						<p className="text-xs text-warn">The stored password is removed when you save.</p>
					) : null}
				</div>
			) : null}
			<div className="grid gap-4 sm:grid-cols-2">
				<Field label="Username" error={errors.username ?? null} helper="Optional.">
					<Input
						mono
						{...NO_AUTOFILL}
						value={values.username}
						disabled={disabled}
						onChange={(e) => set("username", e.target.value)}
					/>
				</Field>
				{none ? null : (
					<Field
						label="Password"
						error={errors.password ?? null}
						helper={credentialHelper(editing, heldPassword, reenter, "Optional.")}
					>
						<PasswordInput
							mono
							autoComplete="new-password"
							value={values.password}
							disabled={disabled || values.clearPassword}
							onChange={(e) => set("password", e.target.value)}
						/>
					</Field>
				)}
			</div>
			{editing && heldPassword && !none ? (
				<div className="flex items-center gap-2.5">
					<Checkbox
						id={clearId}
						checked={values.clearPassword}
						disabled={disabled}
						onCheckedChange={(checked) => {
							set("clearPassword", checked === true);
							if (checked === true) set("password", "");
						}}
					/>
					<label htmlFor={clearId} className="text-[13px] text-fg">
						Remove stored value
						<span className="ml-1.5 text-xs text-muted">(the stored password is deleted)</span>
					</label>
				</div>
			) : null}
			<Field label="From address" required error={errors.from ?? null}>
				<Input
					type="email"
					{...NO_AUTOFILL}
					placeholder="berth@example.com"
					value={values.from}
					disabled={disabled}
					onChange={(e) => set("from", e.target.value)}
				/>
			</Field>
			<Recipients {...props} />
		</>
	);
}

function WebhookFields({ values, errors, disabled, channel, set }: ChannelFieldsProps) {
	const editing = channel !== undefined;
	const heldSecret = channel?.credentials.includes("secret") ?? false;
	const reenter = credentialsToReenter(values, channel).includes("secret");
	return (
		<>
			<Field
				label="URL"
				required={!editing}
				error={errors.url ?? null}
				helper={
					editing
						? "Leave empty to keep the stored URL. Credentials stay tied to the host they were created for."
						: "Receives a JSON POST for every notification."
				}
			>
				<Input
					mono
					type="url"
					{...NO_AUTOFILL}
					placeholder="https://hooks.example.com/berth"
					value={values.url}
					disabled={disabled}
					onChange={(e) => set("url", e.target.value)}
				/>
			</Field>
			<Field
				label="Signing secret"
				required={!editing}
				error={errors.secret ?? null}
				helper={
					credentialHelper(
						editing,
						heldSecret,
						reenter,
						"Copy it now: it is encrypted and cannot be shown again.",
					) ?? undefined
				}
				labelAside={
					<Button
						size="sm"
						variant="ghost"
						leadingIcon={<ArrowsClockwise className="size-3.5" />}
						disabled={disabled}
						onClick={() => set("secret", generateWebhookSecret())}
					>
						Generate
					</Button>
				}
			>
				<Input
					mono
					{...NO_AUTOFILL}
					placeholder={editing && heldSecret ? "Stored" : "At least 16 characters"}
					value={values.secret}
					disabled={disabled}
					onChange={(e) => set("secret", e.target.value)}
					trailing={values.secret ? <CopyButton value={values.secret} label="Copy secret" /> : null}
				/>
			</Field>
			<p className="text-xs leading-relaxed text-muted">
				{WEBHOOK_SIGNATURE_NOTE} A generated secret replaces the stored one, so update the receiver
				too.
			</p>
		</>
	);
}

function TokenFields({ values, errors, disabled, channel, set }: ChannelFieldsProps) {
	const editing = channel !== undefined;
	const clearId = useId();
	const heldToken = channel?.credentials.includes("token") ?? false;
	const reenter = credentialsToReenter(values, channel).includes("token");
	const ntfy = values.kind === "ntfy";
	return (
		<>
			<Field
				label="Base URL"
				required
				error={errors.baseUrl ?? null}
				helper={
					ntfy
						? "The ntfy server. Use https://ntfy.sh or your own."
						: "Address of your Gotify server, without a path."
				}
			>
				<Input
					mono
					type="url"
					{...NO_AUTOFILL}
					placeholder={ntfy ? "https://ntfy.sh" : "https://gotify.example.com"}
					value={values.baseUrl}
					disabled={disabled}
					onChange={(e) => set("baseUrl", e.target.value)}
				/>
			</Field>
			{ntfy ? (
				<Field
					label="Topic"
					required
					error={errors.topic ?? null}
					helper="Letters, digits, - and _. Anyone who knows a topic on a public server can read it, so pick a hard to guess name."
				>
					<Input
						mono
						{...NO_AUTOFILL}
						placeholder="berth-alerts"
						value={values.topic}
						disabled={disabled}
						onChange={(e) => set("topic", e.target.value)}
					/>
				</Field>
			) : null}
			<Field
				label={ntfy ? "Access token" : "Application token"}
				required={!ntfy && !editing}
				error={errors.token ?? null}
				helper={credentialHelper(
					editing,
					heldToken,
					reenter,
					ntfy ? "Optional. Only for protected topics." : undefined,
				)}
			>
				<PasswordInput
					mono
					autoComplete="new-password"
					value={values.token}
					disabled={disabled || values.clearToken}
					onChange={(e) => set("token", e.target.value)}
				/>
			</Field>
			{ntfy && editing && heldToken ? (
				<div className="flex items-center gap-2.5">
					<Checkbox
						id={clearId}
						checked={values.clearToken}
						disabled={disabled}
						onCheckedChange={(checked) => {
							set("clearToken", checked === true);
							if (checked === true) set("token", "");
						}}
					/>
					<label htmlFor={clearId} className="text-[13px] text-fg">
						Remove stored value
						<span className="ml-1.5 text-xs text-muted">(the stored token is deleted)</span>
					</label>
				</div>
			) : null}
		</>
	);
}

/** The inputs of one provider. Credentials are never prefilled: the API does not return them. */
export function ChannelFields(props: ChannelFieldsProps) {
	const { values, errors, disabled, channel, set } = props;
	const editing = channel !== undefined;
	switch (values.kind) {
		case "slack":
		case "discord":
		case "teams":
			return (
				<Field
					label="Webhook URL"
					required={!editing}
					error={errors.webhookUrl ?? null}
					helper={
						editing
							? KEEP
							: values.kind === "slack"
								? "From an incoming webhook app, https://hooks.slack.com/services/..."
								: values.kind === "discord"
									? "From Channel settings, Integrations, Webhooks."
									: "From a Workflows webhook or a channel connector."
					}
				>
					<PasswordInput
						mono
						{...NO_AUTOFILL}
						placeholder={editing ? "Stored" : "https://"}
						value={values.webhookUrl}
						disabled={disabled}
						onChange={(e) => set("webhookUrl", e.target.value)}
					/>
				</Field>
			);
		case "telegram":
			return (
				<>
					<Field
						label="Bot token"
						required={!editing}
						error={errors.botToken ?? null}
						helper={editing ? KEEP : "Create a bot with @BotFather and paste its token."}
					>
						<PasswordInput
							mono
							{...NO_AUTOFILL}
							placeholder={editing ? "Stored" : "123456789:AA..."}
							value={values.botToken}
							disabled={disabled}
							onChange={(e) => set("botToken", e.target.value)}
						/>
					</Field>
					<Field
						label="Chat id"
						required
						error={errors.chatId ?? null}
						helper="A numeric chat id, or @channelname for a public channel. Add the bot to the chat first."
					>
						<Input
							mono
							{...NO_AUTOFILL}
							placeholder="-1001234567890"
							value={values.chatId}
							disabled={disabled}
							onChange={(e) => set("chatId", e.target.value)}
						/>
					</Field>
				</>
			);
		case "email":
			return (
				<>
					<EmailFields {...props} />
					<PrivateTargetNotice kind="email" />
				</>
			);
		case "gotify":
		case "ntfy":
			return (
				<>
					<TokenFields {...props} />
					<PrivateTargetNotice kind={values.kind} />
				</>
			);
		case "webhook":
			return (
				<>
					<WebhookFields {...props} />
					<PrivateTargetNotice kind="webhook" />
				</>
			);
	}
}
