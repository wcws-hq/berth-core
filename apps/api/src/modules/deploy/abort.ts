/** The user cancelled the deployment. */
export class CancelledError extends Error {
	constructor() {
		super("Cancelled by a user.");
		this.name = "CancelledError";
	}
}

/** The control plane is stopping; the deployment is abandoned and reported as interrupted. */
export class ShutdownError extends Error {
	constructor() {
		super("Interrupted: the control plane was shutting down while this deployment ran.");
		this.name = "ShutdownError";
	}
}
