import { UploadSimple } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type FormEvent, useRef, useState } from "react";
import { FormAlert, formatDateTime } from "@/features/org/shared-ui";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input, Textarea } from "@/ui/input";
import { toast } from "@/ui/toast";
import {
	type CertificateDto,
	daysLeftLabel,
	keyLabel,
	STATUS_META,
	suggestName,
	toCreateInput,
	type UploadErrors,
	type UploadField,
	type UploadValues,
	validateUpload,
} from "./certificate-model";
import { readPemFile } from "./read-pem-file";

export interface UploadCertificateDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

export function UploadCertificateDialog(props: UploadCertificateDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

const EMPTY: UploadValues = { name: "", certificatePem: "", privateKeyPem: "" };

function PemField({
	label,
	field,
	placeholder,
	value,
	error,
	disabled,
	helper,
	onChange,
	onLoadError,
	onFileName,
}: {
	label: string;
	field: UploadField;
	placeholder: string;
	value: string;
	error: string | undefined;
	disabled: boolean;
	helper: string;
	onChange: (value: string) => void;
	onLoadError: (field: UploadField, message: string) => void;
	onFileName?: (fileName: string) => void;
}) {
	const input = useRef<HTMLInputElement>(null);

	async function load(e: ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		try {
			onChange(await readPemFile(file));
			onFileName?.(file.name);
		} catch (err) {
			onLoadError(field, err instanceof Error ? err.message : "Could not read the file.");
		}
	}

	return (
		<Field label={label} required error={error ?? null} helper={helper}>
			<div className="flex flex-col gap-1.5">
				<Textarea
					mono
					rows={4}
					wrap="off"
					autoComplete="off"
					autoCapitalize="none"
					spellCheck={false}
					placeholder={placeholder}
					className="text-[12px] leading-[1.35]"
					value={value}
					disabled={disabled}
					onChange={(e) => onChange(e.target.value)}
				/>
				<div className="flex items-center gap-2">
					<input
						ref={input}
						type="file"
						accept=".pem,.crt,.cer,.key,.txt,text/plain,application/x-pem-file"
						className="sr-only"
						tabIndex={-1}
						aria-label={`Load ${label.toLowerCase()} from a file`}
						onChange={(e) => void load(e)}
					/>
					<Button
						size="sm"
						variant="outline"
						leadingIcon={<UploadSimple className="size-3.5" />}
						disabled={disabled}
						onClick={() => input.current?.click()}
					>
						Load from file
					</Button>
					{value ? (
						<Button size="sm" variant="ghost" disabled={disabled} onClick={() => onChange("")}>
							Clear
						</Button>
					) : null}
				</div>
			</div>
		</Field>
	);
}

function Created({ cert, onClose }: { cert: CertificateDto; onClose: () => void }) {
	const meta = STATUS_META[cert.status];
	const rows: [string, string][] = [
		["Common name", cert.commonName ?? "None"],
		["Issuer", cert.issuer],
		["Key", keyLabel(cert.keyType, cert.keyBits)],
		["Valid from", formatDateTime(cert.notBefore)],
		["Valid until", formatDateTime(cert.notAfter)],
		["Chain", `${cert.chainLength} ${cert.chainLength === 1 ? "certificate" : "certificates"}`],
		["Fingerprint (SHA-256)", cert.fingerprint],
	];
	return (
		<div className="flex flex-col gap-4">
			<FormAlert tone="success">
				{cert.name} is stored encrypted and ready to attach to a domain.
			</FormAlert>
			<dl className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px]">
				<dt className="text-muted">Status</dt>
				<dd className="flex items-center gap-2">
					<Badge tone={meta.tone}>{meta.label}</Badge>
					<span className="num text-xs text-muted">
						{daysLeftLabel(cert.status, cert.daysLeft)}
					</span>
				</dd>
				<dt className="text-muted">Names</dt>
				<dd className="flex flex-wrap gap-1">
					{cert.subjects.map((s) => (
						<Badge key={s} mono size="sm">
							{s}
						</Badge>
					))}
				</dd>
				{rows.map(([k, v]) => (
					<div key={k} className="contents">
						<dt className="text-muted">{k}</dt>
						<dd className="num min-w-0 break-all text-fg">{v}</dd>
					</div>
				))}
			</dl>
			<DialogFooter>
				<Button variant="primary" onClick={onClose}>
					Done
				</Button>
			</DialogFooter>
		</div>
	);
}

function Body({ onOpenChange }: UploadCertificateDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const [values, setValues] = useState<UploadValues>(EMPTY);
	const [errors, setErrors] = useState<UploadErrors>({});
	const [created, setCreated] = useState<CertificateDto | null>(null);

	const create = useMutation(
		trpc.certificate.create.mutationOptions({
			onSuccess: (row) => {
				void queryClient.invalidateQueries(trpc.certificate.pathFilter());
				toast.success("Certificate uploaded", { description: row.name });
				setCreated(row);
				// The mutation cache would otherwise keep the PEM texts it was called with.
				setValues(EMPTY);
				create.reset();
			},
		}),
	);

	const set = (field: UploadField, value: string) => {
		setValues((v) => ({ ...v, [field]: value }));
		setErrors((e) => ({ ...e, [field]: undefined }));
		if (create.isError) create.reset();
	};

	function submit(e: FormEvent) {
		e.preventDefault();
		const found = validateUpload(values);
		setErrors(found);
		if (Object.keys(found).length > 0) return;
		create.mutate(toCreateInput(values));
	}

	if (created) {
		return (
			<DialogContent
				size="lg"
				title="Certificate uploaded"
				description="This is what the server read from the chain you uploaded."
			>
				<Created cert={created} onClose={() => onOpenChange(false)} />
			</DialogContent>
		);
	}

	const busy = create.isPending;
	return (
		<DialogContent
			size="lg"
			title="Upload a certificate"
			description="The chain and key are checked against each other, then stored encrypted. The key can only be read back through an audited reveal."
		>
			<form
				onSubmit={submit}
				noValidate
				className="flex flex-col gap-4"
				aria-label="Upload certificate"
			>
				{create.isError ? <FormAlert>{apiError(create.error).message}</FormAlert> : null}
				<Field label="Name" required error={errors.name ?? null}>
					<Input
						autoFocus
						autoComplete="off"
						placeholder="example.com wildcard"
						value={values.name}
						disabled={busy}
						onChange={(e) => set("name", e.target.value)}
					/>
				</Field>
				<PemField
					label="Certificate chain"
					field="certificatePem"
					placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
					helper="Leaf certificate first, then intermediates, as PEM."
					value={values.certificatePem}
					error={errors.certificatePem}
					disabled={busy}
					onChange={(v) => set("certificatePem", v)}
					onLoadError={(f, m) => setErrors((e) => ({ ...e, [f]: m }))}
					onFileName={(n) =>
						setValues((v) => (v.name.trim() === "" ? { ...v, name: suggestName(n) } : v))
					}
				/>
				<PemField
					label="Private key"
					field="privateKeyPem"
					placeholder={"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"}
					helper="Unencrypted PEM. It is sent once over this connection and never kept in the browser."
					value={values.privateKeyPem}
					error={errors.privateKeyPem}
					disabled={busy}
					onChange={(v) => set("privateKeyPem", v)}
					onLoadError={(f, m) => setErrors((e) => ({ ...e, [f]: m }))}
				/>
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost" disabled={busy}>
							Cancel
						</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={busy} loadingLabel="Checking">
						Upload certificate
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
