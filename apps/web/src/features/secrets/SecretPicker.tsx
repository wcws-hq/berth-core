import { useState } from "react";
import { useCan } from "@/features/org/use-me";
import { Combobox } from "@/ui/combobox";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { CreateSecretDialog } from "./SecretDialogs";
import { useEnvironmentSecrets } from "./use-secrets";

const CREATE = "\u0000create";

export interface SecretPickerProps {
	environmentId: string;
	/** Name of the chosen secret, or "". */
	value: string;
	onChange: (secretName: string) => void;
	invalid?: boolean;
	disabled?: boolean;
	id?: string;
}

/**
 * Chooses a secret of one environment by name. A last option creates a new one on the spot and
 * selects it. Without secret:read the list is unavailable and the picker falls back to a text box,
 * because the API still validates the name on save.
 */
export function SecretPicker({
	environmentId,
	value,
	onChange,
	invalid,
	disabled,
	id,
}: SecretPickerProps) {
	const can = useCan();
	const canList = can("secret:read");
	const { query, items } = useEnvironmentSecrets(environmentId, canList);
	const [creating, setCreating] = useState(false);

	if (!canList || query.isError) {
		return (
			<Input
				mono
				id={id}
				value={value}
				invalid={invalid}
				disabled={disabled}
				placeholder="secret-name"
				autoComplete="off"
				onChange={(e) => onChange(e.target.value)}
			/>
		);
	}
	if (query.isPending) return <Skeleton className="h-8 w-full" />;

	const known = items.some((s) => s.name === value);
	const options = [
		...items.map((s) => ({ value: s.name, label: s.name })),
		...(value && !known ? [{ value, label: value, hint: "not found" }] : []),
		...(can("secret:create") ? [{ value: CREATE, label: "Create a new secret..." }] : []),
	];

	return (
		<>
			<Combobox
				id={id}
				options={options}
				value={value}
				invalid={invalid}
				disabled={disabled}
				placeholder="Choose a secret"
				searchPlaceholder="Search secrets"
				emptyLabel="No secrets yet"
				onValueChange={(v) => (v === CREATE ? setCreating(true) : onChange(v))}
			/>
			<CreateSecretDialog
				open={creating}
				onOpenChange={setCreating}
				environmentId={environmentId}
				onCreated={onChange}
			/>
		</>
	);
}
