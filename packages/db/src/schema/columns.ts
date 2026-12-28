import { customType, timestamp } from "drizzle-orm/pg-core";

declare const envelopeBrand: unique symbol;
/** A `wenv1.*` envelope produced by `Keyring.encrypt`. Plaintext cannot be assigned to it. */
export type Envelope = string & { readonly [envelopeBrand]: true };

const ENVELOPE_PREFIX = "wenv1.";

export class PlaintextSecretError extends Error {
	constructor() {
		super("refusing to write a non-envelope value to a secret column");
		this.name = "PlaintextSecretError";
	}
}

/** Narrow a string to `Envelope`; throws for anything that is not an envelope. */
export function toEnvelope(value: string): Envelope {
	if (!value.startsWith(ENVELOPE_PREFIX)) throw new PlaintextSecretError();
	return value as Envelope;
}

/** Secret column: only envelope strings are accepted on write, in the type system and at runtime. */
export const envelope = customType<{ data: Envelope; driverData: string }>({
	dataType: () => "text",
	toDriver: (value) => toEnvelope(value),
	fromDriver: (value) => toEnvelope(value),
});

export const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
/**
 * The JS default keeps millisecond precision so keyset cursors (ISO strings) round-trip exactly;
 * the SQL default only applies to hand-written inserts.
 */
export const createdAt = () =>
	tstz("created_at")
		.notNull()
		.defaultNow()
		.$defaultFn(() => new Date());
export const updatedAt = () => tstz("updated_at").notNull().defaultNow();
