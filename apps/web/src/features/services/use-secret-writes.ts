import { useCallback } from "react";
import { useInvalidateSecrets } from "@/features/secrets/use-secrets";
import { apiError, useTRPCClient } from "@/lib/trpc";
import type { SecretWrite } from "./secret-refs";

export interface SecretWriteOutcome {
	written: SecretWrite[];
	/** The first write that failed; the ones after it were not attempted. */
	failed: { write: SecretWrite; message: string } | null;
}

const RENAME_HINT: Record<SecretWrite["kind"], string> = {
	basicAuth: "user name",
	configFile: "file name",
	envSecret: "app name or variable name",
};

/**
 * Stores the secret values a draft is waiting to save, one after the other, through the audited
 * `secret.create` and `secret.update` procedures. Run this before `service.update`: the spec only
 * references the secrets, and the control plane checks that they exist.
 */
export function useSecretWriter(environmentId: string) {
	const client = useTRPCClient();
	const invalidate = useInvalidateSecrets();

	return useCallback(
		async (
			writes: readonly SecretWrite[],
			/** The environment to store into; the one of the hook unless the caller only just created its own. */
			target: string = environmentId,
		): Promise<SecretWriteOutcome> => {
			const written: SecretWrite[] = [];
			if (writes.length === 0) return { written, failed: null };

			// ids are only needed to replace a value; a fresh list also tells whether a "stored" secret still exists
			const ids = new Map<string, string>();
			try {
				if (writes.some((w) => w.exists)) {
					let cursor: string | undefined;
					do {
						const page = await client.secret.list.query({
							environmentId: target,
							limit: 200,
							...(cursor ? { cursor } : {}),
						});
						for (const s of page.items) ids.set(s.name, s.id);
						cursor = page.nextCursor ?? undefined;
					} while (cursor);
				}
			} catch (e) {
				const first = writes[0];
				return {
					written,
					failed: first ? { write: first, message: apiError(e).message } : null,
				};
			}

			for (const write of writes) {
				try {
					const id = write.exists ? ids.get(write.secretName) : undefined;
					if (id) await client.secret.update.mutate({ id, value: write.value });
					else {
						await client.secret.create.mutate({
							environmentId: target,
							name: write.secretName,
							value: write.value,
						});
					}
					written.push(write);
				} catch (e) {
					const info = apiError(e);
					const message =
						info.code === "CONFLICT"
							? `A secret named ${write.secretName} already exists in this environment. Use another ${RENAME_HINT[write.kind]}, or reference the existing secret instead.`
							: info.message;
					void invalidate();
					return { written, failed: { write, message } };
				}
			}
			void invalidate();
			return { written, failed: null };
		},
		[client, environmentId, invalidate],
	);
}
