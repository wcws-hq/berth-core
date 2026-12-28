type Cidr = { base: number; prefix: number };

function parseCidr(cidr: string): Cidr | undefined {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
	if (!match) return undefined;
	const octets = match.slice(1, 5).map(Number);
	const prefix = Number(match[5]);
	if (octets.some((o) => o > 255) || prefix > 32) return undefined;
	const [a = 0, b = 0, c = 0, d = 0] = octets;
	const address = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
	const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
	return { base: (address & mask) >>> 0, prefix };
}

function overlaps(a: Cidr, b: Cidr): boolean {
	const prefix = Math.min(a.prefix, b.prefix);
	const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
	return (a.base & mask) >>> 0 === (b.base & mask) >>> 0;
}

function format(cidr: Cidr): string {
	const b = cidr.base;
	return `${b >>> 24}.${(b >>> 16) & 255}.${(b >>> 8) & 255}.${b & 255}/${cidr.prefix}`;
}

/**
 * First `prefix`-sized subnet inside `pool` that overlaps none of `used`. IPv6 entries in `used`
 * are ignored. Used when Docker reports its default address pools as exhausted.
 */
export function pickFreeSubnet(pool: string, prefix: number, used: string[]): string | undefined {
	const poolCidr = parseCidr(pool);
	if (!poolCidr || prefix < poolCidr.prefix || prefix > 30) return undefined;
	const taken = used.map(parseCidr).filter((c): c is Cidr => c !== undefined);
	const size = 2 ** (32 - prefix);
	const count = 2 ** (prefix - poolCidr.prefix);
	for (let i = 0; i < count; i++) {
		const candidate: Cidr = { base: (poolCidr.base + i * size) >>> 0, prefix };
		if (!taken.some((t) => overlaps(t, candidate))) return format(candidate);
	}
	return undefined;
}
