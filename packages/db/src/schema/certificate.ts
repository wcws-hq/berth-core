import { index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { createdAt, envelope, tstz, updatedAt } from "./columns";

/** Custom TLS certificate of an organization. Services reference it from `domains[].certificateId`. */
export const certificate = pgTable(
	"certificate",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		/** Envelope with AAD `certificate.chain:<id>`. The PEM chain, leaf first. */
		chain: envelope("chain").notNull(),
		/** Envelope with AAD `certificate.private_key:<id>`. The unencrypted PEM private key. */
		privateKey: envelope("private_key").notNull(),
		/** Parsed from the leaf at upload time; never read from the chain again for display. */
		commonName: text("common_name"),
		/** Subject alternative names (DNS and IP), lowercase. */
		subjects: jsonb("subjects").$type<string[]>().notNull().default([]),
		issuer: text("issuer").notNull(),
		serialNumber: text("serial_number").notNull(),
		/** SHA-256 of the leaf in DER form, lowercase hex. */
		fingerprint: text("fingerprint").notNull(),
		keyType: text("key_type").notNull(),
		keyBits: integer("key_bits").notNull(),
		chainLength: integer("chain_length").notNull(),
		notBefore: tstz("not_before").notNull(),
		notAfter: tstz("not_after").notNull(),
		/** Smallest expiry warning window (days left) already announced for this certificate; null before the first. */
		expiryNoticeDays: integer("expiry_notice_days"),
		createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		uniqueIndex("certificate_org_name_uq").on(t.organizationId, t.name),
		index("certificate_not_after_idx").on(t.notAfter),
	],
);
