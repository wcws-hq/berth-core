import { ensureSetupToken, setupUrl } from "@wcws/db";
import { type CliSettings, withDb } from "../context";
import type { Io } from "../io";

/** Print the setup URL, creating the one-time token if setup is still open. Exit 1 once setup is done. */
export async function setupToken(s: CliSettings, io: Io): Promise<number> {
	const token = await withDb(s, (h) => ensureSetupToken(h.db, s.dataDir));
	if (!token) {
		io.err("Setup is already complete; there is no setup token.");
		return 1;
	}
	io.out(setupUrl(s.baseUrl, token));
	return 0;
}
