import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { DbOrTx } from "./client";
import { instanceSetting, user } from "./schema";

export const SETUP_TOKEN_FILE = ".setup-token";
export const SETUP_DONE_KEY = "setup.completed_at";

export const setupTokenPath = (dataDir: string) => join(dataDir, SETUP_TOKEN_FILE);

/** True once any account exists or the completion marker was written. Setup never reopens. */
export async function isSetupComplete(db: DbOrTx): Promise<boolean> {
	const users = (await db.select({ n: sql<number>`count(*)::int` }).from(user))[0]?.n ?? 0;
	if (users > 0) return true;
	const marker = await db
		.select({ id: instanceSetting.id })
		.from(instanceSetting)
		.where(eq(instanceSetting.key, SETUP_DONE_KEY))
		.limit(1);
	return marker.length > 0;
}

/**
 * Return the one-time setup token, creating it (0600) when setup is still open and no token
 * exists. Returns null once setup is complete.
 */
export async function ensureSetupToken(db: DbOrTx, dataDir: string): Promise<string | null> {
	if (await isSetupComplete(db)) {
		removeSetupToken(dataDir);
		return null;
	}
	const path = setupTokenPath(dataDir);
	if (!existsSync(path)) {
		writeFileSync(path, randomBytes(24).toString("base64url"), { mode: 0o600 });
	}
	chmodSync(path, 0o600);
	return readFileSync(path, "utf8").trim();
}

export function readSetupToken(dataDir: string): string | null {
	const path = setupTokenPath(dataDir);
	return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
}

export function removeSetupToken(dataDir: string): void {
	const path = setupTokenPath(dataDir);
	if (existsSync(path)) unlinkSync(path);
}

export function setupUrl(baseUrl: string, token: string): string {
	return `${baseUrl.replace(/\/$/, "")}/setup#token=${token}`;
}
