/**
 * Deterministic JSON encoding used for signing: object keys sorted, `undefined`
 * dropped, no whitespace. Both the signer and the verifier MUST use this.
 */
export function canonicalize(value: unknown): string {
	if (value === null || typeof value !== "object") {
		if (typeof value === "number" && !Number.isFinite(value)) {
			throw new TypeError("canonicalize: non-finite number");
		}
		return JSON.stringify(value) ?? "null";
	}
	if (Array.isArray(value)) {
		return `[${value.map((v) => (v === undefined ? "null" : canonicalize(v))).join(",")}]`;
	}
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}
