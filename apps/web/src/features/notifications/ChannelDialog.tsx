import { useMutation, useQueryClient } from "@tanstack/react-query";
import { NOTIFICATION_CHANNEL_KINDS, type NotificationChannelKind } from "@wcws/shared";
import { type FormEvent, useState } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { apiFieldErrors } from "@/features/services/issues";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { ChannelFields } from "./ChannelFields";
import {
	buildChannelPatch,
	buildChannelSettings,
	CHANNEL_KIND_INFO,
	type ChannelDto,
	type ChannelFormErrors,
	type ChannelFormValues,
	channelServerErrors,
	channelToForm,
	emptyChannelForm,
	kindLabel,
	validateChannelForm,
} from "./notification-model";
import { ProviderIcon } from "./ProviderIcon";

export interface ChannelDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Present when editing. */
	channel?: ChannelDto;
}

export function ChannelDialog(props: ChannelDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function KindPicker({
	value,
	onChange,
	disabled,
}: {
	value: NotificationChannelKind;
	onChange: (kind: NotificationChannelKind) => void;
	disabled: boolean;
}) {
	return (
		<fieldset className="flex flex-col gap-2">
			<legend className="mb-2 text-[13px] font-medium text-fg">Type</legend>
			<div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
				{NOTIFICATION_CHANNEL_KINDS.map((kind) => (
					<button
						key={kind}
						type="button"
						aria-pressed={value === kind}
						disabled={disabled}
						onClick={() => onChange(kind)}
						className={cn(
							"flex flex-col items-start gap-1.5 rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors focus-ring disabled:opacity-50",
							value === kind
								? "border-accent-line bg-accent-soft text-fg"
								: "border-line-strong text-muted hover:border-white/25 hover:text-fg",
						)}
					>
						<ProviderIcon
							kind={kind}
							className={cn("size-[18px]", value === kind && "text-accent")}
						/>
						<span className="font-medium">{CHANNEL_KIND_INFO[kind].label}</span>
					</button>
				))}
			</div>
			<p className="text-xs text-muted">{CHANNEL_KIND_INFO[value].description}</p>
		</fieldset>
	);
}

function Body({ onOpenChange, channel }: ChannelDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const editing = channel !== undefined;
	const [values, setValues] = useState<ChannelFormValues>(() =>
		channel ? channelToForm(channel) : emptyChannelForm("slack"),
	);
	const [enabled, setEnabled] = useState(true);
	const [errors, setErrors] = useState<ChannelFormErrors>({});

	const set = <K extends keyof ChannelFormValues>(key: K, value: ChannelFormValues[K]) => {
		setValues((v) => ({ ...v, [key]: value }));
		setErrors((e) => (e[key as keyof ChannelFormErrors] ? { ...e, [key]: undefined } : e));
	};

	const done = () => {
		void queryClient.invalidateQueries(trpc.notification.pathFilter());
		onOpenChange(false);
	};
	const create = useMutation(
		trpc.notification.channel.create.mutationOptions({
			onSuccess: (row) => {
				toast.success("Channel added", {
					description: `${row.name}. Add a rule to choose what it receives.`,
				});
				done();
			},
			onError: (e) => setErrors(channelServerErrors(apiFieldErrors(apiError(e), "name"))),
		}),
	);
	const update = useMutation(
		trpc.notification.channel.update.mutationOptions({
			onSuccess: (row) => {
				toast.success("Channel updated", { description: row.name });
				done();
			},
			onError: (e) => setErrors(channelServerErrors(apiFieldErrors(apiError(e), "name"))),
		}),
	);
	const busy = create.isPending || update.isPending;

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateChannelForm(values, channel);
		if (Object.keys(found).length > 0) {
			setErrors(found);
			return;
		}
		setErrors({});
		if (channel) {
			const patch = buildChannelPatch(channel, values);
			if (Object.keys(patch).length === 0) {
				onOpenChange(false);
				return;
			}
			update.mutate({ id: channel.id, ...patch });
		} else {
			create.mutate({
				name: values.name.trim(),
				enabled,
				settings: buildChannelSettings(values),
			});
		}
	}

	return (
		<DialogContent
			size="lg"
			title={editing ? `Edit ${channel.name}` : "Add a channel"}
			description="Credentials are encrypted and never shown again."
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-4"
				aria-label="Notification channel"
			>
				{errors[""] ? <FormAlert>{errors[""]}</FormAlert> : null}
				{editing ? (
					<div className="flex items-center gap-2 text-[13px] text-muted">
						<ProviderIcon kind={channel.kind} />
						<span>{kindLabel(channel.kind)}</span>
						<Badge size="sm">Type cannot be changed</Badge>
					</div>
				) : (
					<KindPicker
						value={values.kind}
						disabled={busy}
						onChange={(kind) => {
							setValues((v) => ({ ...emptyChannelForm(kind), name: v.name }));
							setErrors({});
						}}
					/>
				)}
				<Field label="Name" required error={errors.name ?? null}>
					<Input
						autoFocus
						autoComplete="off"
						placeholder="On-call alerts"
						value={values.name}
						disabled={busy}
						onChange={(e) => set("name", e.target.value)}
					/>
				</Field>
				<ChannelFields
					values={values}
					errors={errors}
					disabled={busy}
					channel={channel}
					set={set}
				/>
				{editing ? null : (
					<div className="flex items-start justify-between gap-6">
						<div>
							<label htmlFor="channel-enabled" className="text-[13px] font-medium text-fg">
								Enabled
							</label>
							<p className="mt-0.5 text-xs text-muted">
								A disabled channel receives nothing, but you can still send a test.
							</p>
						</div>
						<Switch
							id="channel-enabled"
							checked={enabled}
							disabled={busy}
							onCheckedChange={setEnabled}
						/>
					</div>
				)}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Saving">
						{editing ? "Save changes" : "Add channel"}
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
