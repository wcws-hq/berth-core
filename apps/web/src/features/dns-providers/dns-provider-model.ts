import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import {
	DNS_PROVIDER_KINDS,
	DNS_PROVIDER_LABELS,
	DNS_PROVIDER_NAME_MAX,
	DnsCredentialsSchemas,
	DnsProviderCreateSchema,
	type DnsProviderKind,
	DnsProviderNameSchema,
} from "@wcws/shared";

/* Pure model for Settings > DNS providers: the credential fields each provider kind needs, the checks the form runs
 * before a request is made, and the wording of test results and refusals. The API validates again. */

/** Straight from the API, so a contract change fails the typecheck here. */
export type DnsProviderDto = inferRouterOutputs<AppRouter>["dnsProvider"]["list"]["items"][number];

interface CredentialField {
	key: string;
	label: string;
	/** Secrets are write-only: the form never receives them back and renders them as password inputs. */
	secret: boolean;
	placeholder: string;
	helper: string;
	/** Prefilled and may be left alone. */
	defaultValue?: string;
}

export interface KindSpec {
	label: string;
	fields: readonly CredentialField[];
	/** What the credential needs permission to do, in the provider's own words. */
	permissions: string;
}

export const KIND_SPECS: Readonly<Record<DnsProviderKind, KindSpec>> = {
	cloudflare: {
		label: DNS_PROVIDER_LABELS.cloudflare,
		fields: [
			{
				key: "apiToken",
				label: "API token",
				secret: true,
				placeholder: "Token with Zone:DNS:Edit",
				helper: "Create it under My Profile, API Tokens, scoped to the zones you serve.",
			},
		],
		permissions: "Zone: DNS: Edit and Zone: Zone: Read on the zones you serve.",
	},
	route53: {
		label: DNS_PROVIDER_LABELS.route53,
		fields: [
			{
				key: "accessKeyId",
				label: "Access key ID",
				secret: false,
				placeholder: "AKIAIOSFODNN7EXAMPLE",
				helper: "The key id of an IAM user that may change records in your hosted zones.",
			},
			{
				key: "secretAccessKey",
				label: "Secret access key",
				secret: true,
				placeholder: "Secret access key",
				helper: "Shown once by AWS when the key is created.",
			},
			{
				key: "region",
				label: "Region",
				secret: false,
				placeholder: "us-east-1",
				helper: "Route 53 is global; the region only tells the client where to sign requests.",
				defaultValue: "us-east-1",
			},
		],
		permissions:
			"route53:ListHostedZones, route53:GetChange, and route53:ChangeResourceRecordSets on your zones.",
	},
	digitalocean: {
		label: DNS_PROVIDER_LABELS.digitalocean,
		fields: [
			{
				key: "apiToken",
				label: "API token",
				secret: true,
				placeholder: "Personal access token",
				helper: "A personal access token with write scope.",
			},
		],
		permissions: "A personal access token with read and write scope for domains.",
	},
	hetzner: {
		label: DNS_PROVIDER_LABELS.hetzner,
		fields: [
			{
				key: "apiToken",
				label: "API token",
				secret: true,
				placeholder: "Project API token",
				helper: "A read and write token for the project that holds the DNS zones.",
			},
		],
		permissions: "A read and write token for the project that holds the zone.",
	},
};

export const KIND_OPTIONS = DNS_PROVIDER_KINDS.map((k) => ({
	value: k,
	label: DNS_PROVIDER_LABELS[k],
}));

export const WILDCARD_EXPLAINER =
	"A wildcard certificate (*.example.com) covers every direct subdomain with one certificate. Let's Encrypt only issues one after the edge proxy proves it controls the domain's DNS, by writing a temporary record through the provider credentials stored here.";

export const KUBERNETES_LIMIT =
	"Docker nodes only. On Kubernetes the certificate resolver is configured once for the whole cluster, so a service there cannot name a DNS provider. A wildcard domain on Kubernetes needs a custom certificate from Settings, Certificates instead.";

export const KIND_LIMIT =
	"The edge proxy of a node holds the credentials of one provider per kind. Two providers of the same kind cannot serve domains on the same node.";

export type CredentialValues = Readonly<Record<string, string>>;

export function emptyValues(kind: DnsProviderKind): CredentialValues {
	return Object.fromEntries(KIND_SPECS[kind].fields.map((f) => [f.key, f.defaultValue ?? ""]));
}

export type FormErrors = Readonly<Record<string, string>>;

export interface DnsFormInput {
	name: string;
	kind: DnsProviderKind;
	values: CredentialValues;
	/** Editing without replacing credentials: only the name is checked. */
	keepCredentials: boolean;
}

/** Credential values with surrounding whitespace removed, as they are sent. */
export function trimValues(values: CredentialValues): Record<string, string> {
	return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()]));
}

/** Per-field messages, keyed by credential key or `name`. Empty when the form can be sent. */
export function validateDnsForm(input: DnsFormInput): FormErrors {
	const errors: Record<string, string> = {};
	const name = DnsProviderNameSchema.safeParse(input.name);
	if (!name.success) {
		errors.name =
			input.name.trim() === ""
				? "Give the provider a name."
				: `Use at most ${DNS_PROVIDER_NAME_MAX} characters.`;
	}
	if (input.keepCredentials) return errors;
	const parsed = DnsCredentialsSchemas[input.kind].safeParse(trimValues(input.values));
	if (!parsed.success) {
		for (const issue of parsed.error.issues) {
			const key = String(issue.path[0] ?? "");
			const field = KIND_SPECS[input.kind].fields.find((f) => f.key === key);
			if (!field || errors[key]) continue;
			const empty = (input.values[key] ?? "").trim() === "";
			errors[key] = empty
				? `Enter the ${field.label.toLowerCase()}.`
				: `${field.label} ${issue.message}`;
		}
	}
	return errors;
}

/** The create call's input, checked against the same schema the API uses. Null when the form is not valid. */
export function toCreateInput(input: DnsFormInput) {
	const parsed = DnsProviderCreateSchema.safeParse({
		name: input.name,
		kind: input.kind,
		credentials: trimValues(input.values),
	});
	return parsed.success ? parsed.data : null;
}

export type TestState =
	| { state: "untested"; label: string }
	| { state: "ok" | "failed"; label: string; message: string; at: string };

export function testState(lastTest: DnsProviderDto["lastTest"]): TestState {
	if (lastTest === null) return { state: "untested", label: "Not tested" };
	return {
		state: lastTest.ok ? "ok" : "failed",
		label: lastTest.ok ? "Credentials work" : "Test failed",
		message: lastTest.message,
		at: lastTest.at,
	};
}

/** "shop, api and 2 more" for the used-by cell and the delete warning. */
export function usedByLabel(usedBy: readonly { name: string }[]): string {
	if (usedBy.length === 0) return "Not used";
	const names = usedBy.slice(0, 3).map((s) => s.name);
	const rest = usedBy.length - names.length;
	return rest > 0 ? `${names.join(", ")} and ${rest} more` : names.join(", ");
}

export function deleteDescription(provider: Pick<DnsProviderDto, "name" | "usedBy">): string {
	if (provider.usedBy.length > 0) {
		return `${provider.name} still issues certificates for ${usedByLabel(provider.usedBy)}. Deleting is refused while a service uses it: change those domains to another DNS provider or a custom certificate first.`;
	}
	return "The stored credentials are deleted for good. Nodes keep serving certificates they already hold until they expire.";
}

/** Kinds that more than one provider uses, which the proxy of one node cannot hold at once. */
export function duplicateKinds(items: readonly Pick<DnsProviderDto, "kind">[]): DnsProviderKind[] {
	const counts = new Map<DnsProviderKind, number>();
	for (const i of items) counts.set(i.kind, (counts.get(i.kind) ?? 0) + 1);
	return DNS_PROVIDER_KINDS.filter((k) => (counts.get(k) ?? 0) > 1);
}
