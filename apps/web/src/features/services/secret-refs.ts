import { SECRET_NAME_RE } from "@wcws/shared";
import type { FieldIssue } from "./issues";
import type { DiffEntry } from "./spec-diff";
import type { SpecForm } from "./spec-form";

/**
 * Basic auth passwords and secret config files live in environment secrets; the spec only holds
 * their names. This module derives those names, finds the secret values that still have to be
 * written when the draft is saved, and keeps the content out of everything that is shown or diffed.
 */

const MAX_NAME = 128;
/** The API accepts secret values up to 64 KiB. */
const MAX_SECRET_CHARS = 65_536;
export const MIN_PASSWORD_LENGTH = 8;

/** `Storefront-API` becomes `STOREFRONT_API`: upper case, runs of other characters collapsed to one underscore. */
export function secretNamePart(text: string): string {
	return text
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

function joinName(prefix: string, ...parts: string[]): string {
	const body = parts.map((p) => secretNamePart(p) || "X").join("_");
	return `${prefix}_${body}`.slice(0, MAX_NAME);
}

export const basicAuthSecretName = (service: string, username: string): string =>
	joinName("BASICAUTH", service || "SERVICE", username || "USER");

export const configFileSecretName = (service: string, fileName: string): string =>
	joinName("CFGFILE", service || "SERVICE", fileName || "FILE");

/** The environment secret a variable of the guided flow is stored under: `ENV_<SERVICE>_<VARIABLE>`. */
const envSecretName = (service: string, variable: string): string =>
	joinName("ENV", service || "SERVICE", variable || "VARIABLE");

/** The first of `name`, `name_2`, `name_3`... that is not in `taken`. */
function uniqueName(name: string, taken: ReadonlySet<string>): string {
	if (!taken.has(name)) return name;
	for (let n = 2; ; n++) {
		const suffix = `_${n}`;
		const candidate = `${name.slice(0, MAX_NAME - suffix.length)}${suffix}`;
		if (!taken.has(candidate)) return candidate;
	}
}

/**
 * Gives every new basic auth user and secret file that has none yet its secret name. Names already
 * pinned (stored rows, earlier saves) are kept and reserved first, and derived names never collide
 * with them or with each other. Pure; the form is not changed.
 */
export function resolveSecretRefs(f: SpecForm, serviceName: string): SpecForm {
	const taken = new Set<string>([
		...f.secretEnv.map((s) => s.secretName.trim()),
		...f.basicAuth.map((u) => u.secretName),
		...f.configMounts.flatMap((m) => m.files.map((file) => file.secretName)),
	]);
	taken.delete("");
	const claim = (name: string): string => {
		const unique = uniqueName(name, taken);
		taken.add(unique);
		return unique;
	};
	return {
		...f,
		secretEnv: f.secretEnv.map((s) =>
			s.value !== undefined && s.secretName.trim() === ""
				? { ...s, secretName: claim(envSecretName(serviceName, s.name.trim())) }
				: s,
		),
		basicAuth: f.basicAuth.map((u) =>
			u.secretName === ""
				? { ...u, secretName: claim(basicAuthSecretName(serviceName, u.username.trim())) }
				: u,
		),
		configMounts: f.configMounts.map((m) => ({
			...m,
			files: m.files.map((file) =>
				file.secret && file.secretName === ""
					? { ...file, secretName: claim(configFileSecretName(serviceName, file.name.trim())) }
					: file,
			),
		})),
	};
}

/** Where a pending value sits in the form, in spec path terms, so a failed write lands on its field. */
export interface SecretWrite {
	kind: "basicAuth" | "configFile" | "envSecret";
	/** Path of the field holding the pending value. */
	path: string;
	/** Row-level path of the reference, for display. */
	label: string;
	secretName: string;
	value: string;
	/** The secret is known to exist, so the value replaces it. A new one is created. */
	exists: boolean;
}

/** Every secret value waiting to be stored, from a form whose names are resolved. */
export function planSecretWrites(f: SpecForm, serviceName: string): SecretWrite[] {
	const r = resolveSecretRefs(f, serviceName);
	const out: SecretWrite[] = [];
	r.basicAuth.forEach((u, i) => {
		if (u.password === "") return;
		out.push({
			kind: "basicAuth",
			path: `basicAuth.users.${i}.password`,
			label: `Password of ${u.username.trim() || "user"}`,
			secretName: u.secretName,
			value: u.password,
			exists: u.stored,
		});
	});
	r.configMounts.forEach((m, mi) => {
		m.files.forEach((file, fi) => {
			if (!file.secret || file.content === "") return;
			out.push({
				kind: "configFile",
				path: `configMounts.${mi}.files.${fi}.content`,
				label: `${m.mountPath.trim()}/${file.name.trim()}`,
				secretName: file.secretName,
				value: file.content,
				exists: file.stored,
			});
		});
	});
	r.secretEnv.forEach((s, i) => {
		if (s.value === undefined || s.value === "") return;
		out.push({
			kind: "envSecret",
			path: `secretEnv.${i}.value`,
			label: `Value of ${s.name.trim() || "the variable"}`,
			secretName: s.secretName,
			value: s.value,
			exists: false,
		});
	});
	return out;
}

/**
 * After a successful write: pin the secret name on the row, mark it stored and drop the pending
 * value from memory. Rows are found by the write's path, so this is safe to call after a partial run.
 */
export function markWritten(
	f: SpecForm,
	serviceName: string,
	written: readonly SecretWrite[],
): SpecForm {
	const done = new Set(written.map((w) => w.path));
	const r = resolveSecretRefs(f, serviceName);
	return {
		...r,
		secretEnv: r.secretEnv.map((s, i) =>
			done.has(`secretEnv.${i}.value`) ? { ...s, value: undefined } : s,
		),
		basicAuth: r.basicAuth.map((u, i) =>
			done.has(`basicAuth.users.${i}.password`) ? { ...u, password: "", stored: true } : u,
		),
		configMounts: r.configMounts.map((m, mi) => ({
			...m,
			files: m.files.map((file, fi) =>
				done.has(`configMounts.${mi}.files.${fi}.content`)
					? { ...file, content: "", stored: true }
					: file,
			),
		})),
	};
}

/** Paths whose secret does not exist yet, so a "secret not found" preflight answer is expected for them. */
export function pendingSecretPaths(f: SpecForm): Set<string> {
	const out = new Set<string>();
	f.secretEnv.forEach((s, i) => {
		if (s.value !== undefined) out.add(`secretEnv.${i}.secretName`);
	});
	f.basicAuth.forEach((u, i) => {
		if (!u.stored) out.add(`basicAuth.users.${i}.secretName`);
	});
	f.configMounts.forEach((m, mi) => {
		m.files.forEach((file, fi) => {
			if (file.secret && !file.stored) out.add(`configMounts.${mi}.files.${fi}.secretName`);
		});
	});
	return out;
}

const SECTION_OF_WRITE: Record<SecretWrite["kind"], string> = {
	basicAuth: "basicAuth",
	configFile: "configMounts",
	envSecret: "secretEnv",
};

/** Entries for the review dialog: the spec diff cannot see secret values, so a pending write is listed on its own. */
export function secretWriteEntries(writes: readonly SecretWrite[]): DiffEntry[] {
	return writes.map((w) => ({
		section: SECTION_OF_WRITE[w.kind],
		path: `secret ${w.secretName}`,
		kind: w.exists ? "changed" : "added",
		...(w.exists ? { before: "stored value" } : {}),
		after: w.exists ? "new value (hidden)" : "new secret (value hidden)",
	}));
}

/** Missing or unusable values for the secrets this save has to create. */
export function secretInputIssues(f: SpecForm): FieldIssue[] {
	const out: FieldIssue[] = [];
	const err = (path: string, message: string) =>
		out.push({ path, message, severity: "error", origin: "form" });
	f.secretEnv.forEach((s, i) => {
		if (s.value === undefined) return;
		const at = `secretEnv.${i}.value`;
		if (s.value === "") err(at, "Enter a value for this secret.");
		else if (s.value.length > MAX_SECRET_CHARS) err(at, "A secret can be up to 64 KiB.");
	});
	f.basicAuth.forEach((u, i) => {
		const at = `basicAuth.users.${i}.password`;
		if (u.password === "" && !u.stored) err(at, "Set a password for this user.");
		else if (u.password !== "" && u.password.length < MIN_PASSWORD_LENGTH) {
			err(at, `Use at least ${MIN_PASSWORD_LENGTH} characters.`);
		} else if (u.password.length > MAX_SECRET_CHARS) err(at, "Passwords can be up to 64 KiB.");
		if (u.secretName !== "" && !SECRET_NAME_RE.test(u.secretName)) {
			err(`basicAuth.users.${i}.secretName`, "Use letters, digits, dot, dash and underscore.");
		}
	});
	f.configMounts.forEach((m, mi) => {
		m.files.forEach((file, fi) => {
			if (!file.secret) return;
			const at = `configMounts.${mi}.files.${fi}.content`;
			if (file.content === "" && !file.stored) {
				err(at, "Enter the file content, or turn the secret option off.");
			} else if (file.content.length > MAX_SECRET_CHARS) {
				err(at, "A secret file can be up to 64 KiB.");
			}
		});
	});
	return out;
}

/* ------------------------------------------------------------------ password generation */

const UNAMBIGUOUS_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** A random password from the browser CSPRNG, without look-alike characters. Rejection sampling keeps it unbiased. */
export function generatePassword(length = 24): string {
	const limit = 256 - (256 % UNAMBIGUOUS_ALPHABET.length);
	let out = "";
	while (out.length < length) {
		const bytes = new Uint8Array(length * 2);
		crypto.getRandomValues(bytes);
		for (const b of bytes) {
			if (b < limit && out.length < length)
				out += UNAMBIGUOUS_ALPHABET.charAt(b % UNAMBIGUOUS_ALPHABET.length);
		}
	}
	return out;
}
