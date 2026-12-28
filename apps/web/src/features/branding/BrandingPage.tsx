import { Plus, Trash, UploadSimple } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BrandingAssetKind, PublicBranding } from "@wcws/shared";
import { type ChangeEvent, type FormEvent, useEffect, useRef, useState } from "react";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert, SettingsBlock } from "@/features/org/shared-ui";
import { useCan } from "@/features/org/use-me";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { LogoMark } from "@/ui/wordmark";
import {
	ASSET_ACCEPT,
	accentRequirement,
	accentState,
	type BrandingDraft,
	type BrandingErrors,
	canAddFooterLink,
	checkAssetFile,
	draftFromBranding,
	draftsEqual,
	parseBrandingDraft,
	previewStyle,
	safeFooterLinks,
	showPoweredBy,
	toBase64,
} from "./branding-model";

const PLACEHOLDER_HEADLINE = "Sign in";
const PLACEHOLDER_SUBTITLE = "Use your account to continue.";

function AssetField({
	kind,
	label,
	helper,
	url,
	disabled,
}: {
	kind: BrandingAssetKind;
	label: string;
	helper: string;
	url: string | null;
	disabled: boolean;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const input = useRef<HTMLInputElement>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const changed = () => {
		void queryClient.invalidateQueries(trpc.branding.pathFilter());
	};
	const upload = useMutation(
		trpc.branding.uploadAsset.mutationOptions({
			onSuccess: () => {
				changed();
				toast.success(`${label} updated`);
			},
		}),
	);
	const remove = useMutation(
		trpc.branding.removeAsset.mutationOptions({
			onSuccess: () => {
				changed();
				toast.success(`${label} removed`);
			},
		}),
	);

	async function pick(e: ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		const check = checkAssetFile(file);
		if (!check.ok) {
			setProblem(check.message);
			return;
		}
		setProblem(null);
		upload.mutate({ kind, data: toBase64(new Uint8Array(await file.arrayBuffer())) });
	}

	const busy = upload.isPending || remove.isPending;
	const error = problem ?? (upload.isError ? apiError(upload.error).message : null);
	return (
		<Field label={label} helper={helper} error={error}>
			<div className="flex items-center gap-3">
				<span className="grid size-12 shrink-0 place-items-center overflow-hidden rounded-lg border border-line-strong bg-surface-1">
					{url ? (
						<img
							src={url}
							alt={`Current ${label.toLowerCase()}`}
							className="size-9 object-contain"
						/>
					) : (
						<LogoMark className="size-7 opacity-70" />
					)}
				</span>
				<input
					ref={input}
					type="file"
					accept={ASSET_ACCEPT}
					className="sr-only"
					tabIndex={-1}
					aria-label={`Choose ${label.toLowerCase()} file`}
					onChange={(e) => void pick(e)}
				/>
				<Button
					variant="secondary"
					size="sm"
					disabled={disabled || busy}
					loading={upload.isPending}
					loadingLabel="Uploading"
					leadingIcon={<UploadSimple className="size-4" />}
					onClick={() => input.current?.click()}
				>
					{url ? "Replace" : "Upload"}
				</Button>
				{url ? (
					<IconButton
						label={`Remove ${label.toLowerCase()}`}
						icon={<Trash />}
						size="sm"
						disabled={disabled || busy}
						onClick={() => remove.mutate({ kind })}
					/>
				) : null}
			</div>
		</Field>
	);
}

/** A small stand-in for the sign-in page that reacts to the draft before anything is saved. */
function Preview({ draft, branding }: { draft: BrandingDraft; branding: PublicBranding }) {
	const name = draft.productName.trim() || "Berth";
	const links = safeFooterLinks(draft.footerLinks.filter((l) => l.label.trim() !== ""));
	return (
		<figure aria-label="Preview of the sign-in page" className="m-0">
			<div
				style={previewStyle(draft)}
				className="flex min-h-[22rem] flex-col justify-between overflow-hidden rounded-xl border border-line-strong bg-bg p-6"
			>
				<header className="flex items-center gap-2.5">
					{branding.logoUrl ? (
						<img src={branding.logoUrl} alt="" className="size-6 rounded-md object-contain" />
					) : (
						<LogoMark />
					)}
					<span className="truncate text-[14px] font-semibold tracking-tight text-fg">{name}</span>
				</header>
				<div className="flex flex-col gap-3">
					<h3 className="text-xl font-semibold tracking-tight text-fg">
						{draft.loginHeadline.trim() || PLACEHOLDER_HEADLINE}
					</h3>
					<p className="text-[13px] text-muted">
						{draft.loginSubtitle.trim() || PLACEHOLDER_SUBTITLE}
					</p>
					<div className="mt-1 flex flex-col gap-2">
						<div className="h-9 rounded-md border border-line-strong bg-surface-1" />
						<div className="h-9 rounded-md border border-line-strong bg-surface-1" />
						<div className="grid h-9 place-items-center rounded-md bg-accent text-[13px] font-medium text-accent-fg">
							Sign in
						</div>
						<span className="text-xs text-accent">Continue with your identity provider</span>
					</div>
				</div>
				<footer className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-faint">
					{links.map((l) => (
						<span key={`${l.label}|${l.url}`} className="text-muted underline-offset-4">
							{l.label}
						</span>
					))}
					{showPoweredBy({ hidePoweredBy: draft.hidePoweredBy }) ? (
						<span>Powered by Berth</span>
					) : null}
				</footer>
			</div>
			<figcaption className="mt-2 text-xs text-faint">
				Live preview. Nothing changes for anyone until you save.
			</figcaption>
		</figure>
	);
}

function AccentField({
	value,
	error,
	disabled,
	onChange,
}: {
	value: string;
	error: string | undefined;
	disabled: boolean;
	onChange: (v: string) => void;
}) {
	const state = accentState(value);
	const hint =
		state.state === "empty"
			? "Leave empty to keep the built-in mint accent."
			: state.state === "invalid"
				? "Enter a hex colour such as #3ddc97."
				: state.state === "low-contrast"
					? `Too dark to read on the black console: ${state.ratio.toFixed(1)}:1, needs ${accentRequirement}.`
					: `Readable: ${state.ratio.toFixed(1)}:1 against the black console.`;
	return (
		<Field label="Accent colour" error={error ?? null} helper={hint}>
			<div className="flex items-center gap-2">
				<Input
					mono
					autoComplete="off"
					spellCheck={false}
					placeholder="#3ddc97"
					value={value}
					disabled={disabled}
					wrapperClassName="max-w-[11rem]"
					onChange={(e) => onChange(e.target.value)}
				/>
				<input
					type="color"
					aria-label="Pick the accent colour"
					className={cn(
						"size-8 shrink-0 cursor-pointer rounded-md border border-line-strong bg-transparent p-0.5",
						"disabled:cursor-not-allowed disabled:opacity-45",
					)}
					value={state.state === "ok" ? state.hex : "#3ddc97"}
					disabled={disabled}
					onChange={(e) => onChange(e.target.value)}
				/>
			</div>
		</Field>
	);
}

function BrandingForm({ branding, editable }: { branding: PublicBranding; editable: boolean }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const saved = draftFromBranding(branding);
	const [draft, setDraft] = useState<BrandingDraft>(saved);
	const [errors, setErrors] = useState<BrandingErrors>({});
	const [submitted, setSubmitted] = useState(false);
	const disabled = !editable || !can("settings:update");
	const savedSignature = JSON.stringify(saved);

	// Follow the server after a save, a reload or another admin's change; the form stays what the person typed otherwise.
	useEffect(() => {
		setDraft(JSON.parse(savedSignature) as BrandingDraft);
	}, [savedSignature]);

	const save = useMutation(
		trpc.branding.update.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.branding.pathFilter());
				toast.success("Branding saved");
			},
		}),
	);

	const set = <K extends keyof BrandingDraft>(key: K, value: BrandingDraft[K]) => {
		setDraft((d) => ({ ...d, [key]: value }));
		if (submitted) setErrors({});
		if (save.isError) save.reset();
	};

	function submit(e: FormEvent) {
		e.preventDefault();
		setSubmitted(true);
		const parsed = parseBrandingDraft(draft);
		if (!parsed.ok) {
			setErrors(parsed.errors);
			return;
		}
		setErrors({});
		save.mutate(parsed.value);
	}

	const dirty = !draftsEqual(draft, saved);
	return (
		<form onSubmit={submit} noValidate aria-label="Branding" className="flex flex-col gap-2">
			{editable ? null : (
				<FormAlert tone="warn" className="mb-4">
					Branding belongs to the first organization of this installation. You can see it here, but
					only that organization changes it.
				</FormAlert>
			)}
			{save.isError ? <FormAlert className="mb-4">{apiError(save.error).message}</FormAlert> : null}
			<div className="grid gap-x-10 gap-y-8 2xl:grid-cols-[minmax(0,1fr)_22rem]">
				<div className="min-w-0">
					<SettingsBlock
						title="Identity"
						description="The name and images people see in the console and on the sign-in page."
						tone="overview"
					>
						<div className="flex max-w-xl flex-col gap-5">
							<Field label="Product name" required error={errors.productName ?? null}>
								<Input
									autoComplete="off"
									value={draft.productName}
									disabled={disabled}
									maxLength={40}
									onChange={(e) => set("productName", e.target.value)}
								/>
							</Field>
							<AssetField
								kind="logo"
								label="Logo"
								helper="PNG, JPEG, WebP or SVG, up to 256 KiB. Shown next to the name; square works best."
								url={branding.logoUrl}
								disabled={disabled}
							/>
							<AssetField
								kind="favicon"
								label="Favicon"
								helper="The icon in the browser tab. The same formats and size."
								url={branding.faviconUrl}
								disabled={disabled}
							/>
						</div>
					</SettingsBlock>
					<SettingsBlock
						title="Accent colour"
						description="Buttons, focus rings and highlights. It has to stay readable on the black console, so too-dark colours are refused."
						tone="overview"
					>
						<div className="max-w-xl">
							<AccentField
								value={draft.accentColor}
								error={errors.accentColor}
								disabled={disabled}
								onChange={(v) => set("accentColor", v)}
							/>
						</div>
					</SettingsBlock>
					<SettingsBlock
						title="Sign-in page"
						description="Wording and links on the page people see before they sign in."
						tone="overview"
					>
						<div className="flex max-w-xl flex-col gap-5">
							<Field label="Headline" error={errors.loginHeadline ?? null}>
								<Input
									autoComplete="off"
									placeholder={PLACEHOLDER_HEADLINE}
									value={draft.loginHeadline}
									disabled={disabled}
									maxLength={120}
									onChange={(e) => set("loginHeadline", e.target.value)}
								/>
							</Field>
							<Field label="Subtitle" error={errors.loginSubtitle ?? null}>
								<Input
									autoComplete="off"
									placeholder={PLACEHOLDER_SUBTITLE}
									value={draft.loginSubtitle}
									disabled={disabled}
									maxLength={240}
									onChange={(e) => set("loginSubtitle", e.target.value)}
								/>
							</Field>
							<fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
								<legend className="mb-2 text-[13px] font-medium text-fg">Footer links</legend>
								{draft.footerLinks.map((link, i) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place and have no id
									<div key={i} className="flex flex-col gap-1">
										<div className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] items-center gap-2">
											<Input
												aria-label={`Footer link ${i + 1} label`}
												placeholder="Status"
												value={link.label}
												disabled={disabled}
												maxLength={40}
												onChange={(e) =>
													set(
														"footerLinks",
														draft.footerLinks.map((l, j) =>
															j === i ? { ...l, label: e.target.value } : l,
														),
													)
												}
											/>
											<Input
												mono
												aria-label={`Footer link ${i + 1} address`}
												placeholder="https://status.example.com"
												value={link.url}
												disabled={disabled}
												autoCapitalize="none"
												spellCheck={false}
												onChange={(e) =>
													set(
														"footerLinks",
														draft.footerLinks.map((l, j) =>
															j === i ? { ...l, url: e.target.value } : l,
														),
													)
												}
											/>
											<IconButton
												label={`Remove footer link ${i + 1}`}
												icon={<Trash />}
												size="sm"
												disabled={disabled}
												onClick={() =>
													set(
														"footerLinks",
														draft.footerLinks.filter((_, j) => j !== i),
													)
												}
											/>
										</div>
										{[errors[`footerLinks.${i}.label`], errors[`footerLinks.${i}.url`]]
											.filter((m): m is string => m !== undefined)
											.map((m) => (
												<p key={m} role="alert" className="text-xs text-danger">
													{m}
												</p>
											))}
									</div>
								))}
								{errors.footerLinks ? (
									<p role="alert" className="text-xs text-danger">
										{errors.footerLinks}
									</p>
								) : null}
								<div>
									<Button
										variant="tint"
										size="sm"
										disabled={disabled || !canAddFooterLink(draft.footerLinks)}
										leadingIcon={<Plus className="size-4" />}
										onClick={() =>
											set("footerLinks", [...draft.footerLinks, { label: "", url: "" }])
										}
									>
										Add link
									</Button>
									<p className="mt-2 text-xs text-muted">Up to 5 links, https only.</p>
								</div>
							</fieldset>
							<div className="flex items-start justify-between gap-6 py-1">
								<div className="min-w-0">
									<label htmlFor="hide-powered-by" className="text-[13px] font-medium text-fg">
										Hide "Powered by"
									</label>
									<p className="mt-0.5 max-w-[52ch] text-xs leading-relaxed text-muted">
										Removes the line that names the software from the sign-in page footer.
									</p>
								</div>
								<Switch
									id="hide-powered-by"
									checked={draft.hidePoweredBy}
									disabled={disabled}
									onCheckedChange={(v) => set("hidePoweredBy", v)}
								/>
							</div>
						</div>
					</SettingsBlock>
					{disabled ? null : (
						<div className="flex items-center gap-3 pt-6">
							<Button
								type="submit"
								variant="primary"
								disabled={!dirty}
								loading={save.isPending}
								loadingLabel="Saving"
							>
								Save branding
							</Button>
							{dirty ? (
								<Button
									variant="ghost"
									onClick={() => {
										setDraft(saved);
										setErrors({});
									}}
								>
									Discard changes
								</Button>
							) : null}
						</div>
					)}
				</div>
				<aside className="2xl:sticky 2xl:top-[calc(var(--topbar-h)+2rem)] 2xl:self-start">
					<Preview draft={draft} branding={branding} />
				</aside>
			</div>
		</form>
	);
}

function BrandingLoader() {
	const trpc = useTRPC();
	const query = useQuery(trpc.branding.manage.queryOptions());
	if (query.isPending) return <Skeleton className="h-72 w-full" />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load branding"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	return <BrandingForm branding={query.data.branding} editable={query.data.editable} />;
}

export function BrandingPage() {
	return (
		<RequirePermission permission="settings:read">
			<BrandingLoader />
		</RequirePermission>
	);
}
