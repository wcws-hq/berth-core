import { AppError } from "@wcws/shared";

/**
 * A template (or a request to instantiate one) uses something this platform cannot run
 * faithfully. Always raised instead of dropping the construct silently.
 */
export class UnsupportedConstructError extends AppError {
	readonly construct: string;
	readonly reason: string;

	constructor(templateId: string, construct: string, reason: string) {
		super("BAD_REQUEST", `Template "${templateId}" is not supported: ${construct}: ${reason}`, {
			templateId,
			construct,
		});
		this.name = "UnsupportedConstructError";
		this.construct = construct;
		this.reason = reason;
	}
}

export class TemplateNotFoundError extends AppError {
	constructor(templateId: string) {
		super("NOT_FOUND", `Template "${templateId}" does not exist.`, { templateId });
		this.name = "TemplateNotFoundError";
	}
}

/** The template definition itself is malformed (bad TOML/YAML, unknown variable, bad helper arguments). */
export class TemplateDefinitionError extends AppError {
	/** The message without the template prefix. */
	readonly detail: string;

	constructor(templateId: string, message: string) {
		super("BAD_REQUEST", `Template "${templateId}" is invalid: ${message}`, { templateId });
		this.name = "TemplateDefinitionError";
		this.detail = message;
	}
}
