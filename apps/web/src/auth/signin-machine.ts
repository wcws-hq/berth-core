export type TwoFactorMethod = "totp" | "recovery";

export type SignInState =
	| { step: "credentials"; busy: "idle" | "password" | "passkey"; error: string | null }
	| {
			step: "two-factor";
			method: TwoFactorMethod;
			busy: boolean;
			error: string | null;
			/** Methods the account has enabled, when the server reports them. */
			available: readonly string[];
	  }
	| { step: "done" };

export type SignInEvent =
	| { type: "SUBMIT_PASSWORD" }
	| { type: "SUBMIT_PASSKEY" }
	| { type: "TWO_FACTOR_REQUIRED"; methods?: readonly string[] }
	| { type: "SUBMIT_CODE" }
	| { type: "SWITCH_METHOD"; method: TwoFactorMethod }
	| { type: "FAILED"; message: string }
	| { type: "SUCCEEDED" }
	| { type: "BACK_TO_CREDENTIALS" };

export const initialSignInState: SignInState = { step: "credentials", busy: "idle", error: null };

/**
 * Pure state machine for the sign-in flow. Illegal transitions (for example submitting a code
 * while already verifying) return the same state object so the UI can never double-submit.
 */
export function signInReducer(state: SignInState, event: SignInEvent): SignInState {
	switch (state.step) {
		case "credentials": {
			switch (event.type) {
				case "SUBMIT_PASSWORD":
					return state.busy === "idle" ? { ...state, busy: "password", error: null } : state;
				case "SUBMIT_PASSKEY":
					return state.busy === "idle" ? { ...state, busy: "passkey", error: null } : state;
				case "TWO_FACTOR_REQUIRED":
					return state.busy === "password"
						? {
								step: "two-factor",
								method: "totp",
								busy: false,
								error: null,
								available: event.methods ?? [],
							}
						: state;
				case "FAILED":
					return state.busy === "idle" ? state : { ...state, busy: "idle", error: event.message };
				case "SUCCEEDED":
					return state.busy === "idle" ? state : { step: "done" };
				default:
					return state;
			}
		}
		case "two-factor": {
			switch (event.type) {
				case "SUBMIT_CODE":
					return state.busy ? state : { ...state, busy: true, error: null };
				case "SWITCH_METHOD":
					return state.busy || state.method === event.method
						? state
						: { ...state, method: event.method, error: null };
				case "FAILED":
					return state.busy ? { ...state, busy: false, error: event.message } : state;
				case "SUCCEEDED":
					return state.busy ? { step: "done" } : state;
				case "BACK_TO_CREDENTIALS":
					return state.busy ? state : initialSignInState;
				default:
					return state;
			}
		}
		case "done":
			return state;
	}
}
