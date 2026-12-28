const BINARY: Record<string, number> = {
	Ki: 1024,
	Mi: 1024 ** 2,
	Gi: 1024 ** 3,
	Ti: 1024 ** 4,
	Pi: 1024 ** 5,
};
const DECIMAL: Record<string, number> = {
	n: 1e-9,
	u: 1e-6,
	m: 1e-3,
	"": 1,
	k: 1e3,
	K: 1e3,
	M: 1e6,
	G: 1e9,
	T: 1e12,
	P: 1e15,
};

/** Parses a Kubernetes resource.Quantity ("250m", "128974848n", "12Mi", "3") into a plain number. */
export function parseQuantity(input: string): number {
	const m = /^([0-9]+(?:\.[0-9]+)?)([A-Za-z]*)$/.exec(input.trim());
	if (!m) throw new Error(`invalid Kubernetes quantity: ${input}`);
	const value = Number(m[1]);
	const suffix = m[2] ?? "";
	const factor = BINARY[suffix] ?? DECIMAL[suffix];
	if (factor === undefined) throw new Error(`unknown quantity suffix in ${input}`);
	return value * factor;
}
