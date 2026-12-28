import { authErrorMessage, networkMessage } from "@/features/auth/auth-errors";

interface AuthResult<T> {
	data: T | null;
	error: { message?: string; code?: string; status?: number; statusText?: string } | null;
}

/** Awaits a Better Auth client call and turns its `{ data, error }` result into data or a thrown Error with a readable message. */
export async function authCall<T>(
	call: Promise<AuthResult<T>>,
	fallback: string,
): Promise<T | null> {
	let res: AuthResult<T>;
	try {
		res = await call;
	} catch (e) {
		throw new Error(networkMessage(e));
	}
	if (res.error) throw new Error(authErrorMessage(res.error, fallback));
	return res.data;
}
