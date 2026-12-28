import { passkeyClient } from "@better-auth/passkey/client";
import { organizationClient, twoFactorClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/**
 * Same-origin Better Auth client. In dev Vite proxies `/api` to the control plane, in
 * production the API serves this bundle, so no baseURL is configured on purpose: the session
 * cookie stays httpOnly + SameSite and there is no cross-origin surface.
 */
export const authClient = createAuthClient({
	basePath: "/api/auth",
	plugins: [twoFactorClient(), passkeyClient(), organizationClient()],
});
