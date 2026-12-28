/**
 * Address classification shared by everything that opens a connection to an operator-supplied host: the control
 * plane's outbound fetch (SSRF guard) and the agent's probe runner. Pure functions on IP literals, no DNS.
 */

export type AddressClass = "public" | "loopback" | "blocked";

const v4 = (ip: string): number[] | null => {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
	return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
};

function classifyV4(o: readonly number[]): AddressClass {
	const [a = 0, b = 0, c = 0] = o;
	if (a === 127) return "loopback";
	if (a === 0 || a === 10 || a >= 224) return "blocked";
	if (a === 100 && b >= 64 && b <= 127) return "blocked";
	if (a === 169 && b === 254) return "blocked";
	if (a === 172 && b >= 16 && b <= 31) return "blocked";
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return "blocked";
	if (a === 192 && b === 88 && c === 99) return "blocked";
	if (a === 192 && b === 168) return "blocked";
	if (a === 198 && (b === 18 || b === 19)) return "blocked";
	if (a === 198 && b === 51 && c === 100) return "blocked";
	if (a === 203 && b === 0 && c === 113) return "blocked";
	return "public";
}

/** Expand an IPv6 literal into eight 16-bit groups, or null when it is not a valid address. */
function v6Groups(ip: string): number[] | null {
	let text = ip.split("%")[0] ?? "";
	const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
	if (dotted?.[1]) {
		const o = v4(dotted[1]);
		if (!o) return null;
		const hi = ((o[0] ?? 0) << 8) | (o[1] ?? 0);
		const lo = ((o[2] ?? 0) << 8) | (o[3] ?? 0);
		text = `${text.slice(0, text.length - dotted[1].length)}${hi.toString(16)}:${lo.toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const parse = (s: string): number[] | null => {
		if (s === "") return [];
		const groups = s
			.split(":")
			.map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? Number.parseInt(g, 16) : -1));
		return groups.some((g) => g < 0) ? null : groups;
	};
	const head = parse(halves[0] ?? "");
	const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
	if (!head || !tail) return null;
	if (halves.length === 1) return head.length === 8 ? head : null;
	const fill = 8 - head.length - tail.length;
	return fill < 1 ? null : [...head, ...new Array<number>(fill).fill(0), ...tail];
}

/** 4 or 6 for an IP literal, 0 for anything else. The browser-safe counterpart of `isIP` from `node:net`. */
const isIP = (ip: string): 0 | 4 | 6 => {
	if (v4(ip)) return 4;
	return ip.includes(":") && v6Groups(ip) ? 6 : 0;
};

/** The IPv4 address an IPv6 form embeds (mapped, compatible, NAT64, 6to4), or null. */
function embeddedV4(g: readonly number[]): number[] | null {
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
	const quad = (hi: number, lo: number) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
		return quad(g6, g7);
	}
	if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
		return quad(g6, g7);
	}
	if (g0 === 0x2002) return quad(g1, g2);
	return null;
}

function classifyV6(g: readonly number[]): AddressClass {
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0] = g;
	if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "loopback";
	if (g.every((x) => x === 0)) return "blocked";
	const embedded = embeddedV4(g);
	if (embedded) return classifyV4(embedded);
	if ((g0 & 0xfe00) === 0xfc00) return "blocked"; // unique local
	if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return "blocked"; // link-local, site-local
	if ((g0 & 0xff00) === 0xff00) return "blocked"; // multicast
	if (g0 === 0x2001 && g1 === 0x0db8) return "blocked"; // documentation
	if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return "blocked"; // discard prefix
	return "public";
}

/** Classify one IP literal. Anything that does not parse is blocked. */
export function classifyAddress(ip: string): AddressClass {
	const kind = isIP(ip);
	if (kind === 4) {
		const o = v4(ip);
		return o ? classifyV4(o) : "blocked";
	}
	if (kind === 6) {
		const g = v6Groups(ip);
		return g ? classifyV6(g) : "blocked";
	}
	return "blocked";
}

const lanV4 = (o: readonly number[]): boolean => {
	const [a = 0, b = 0] = o;
	return (
		a === 10 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 100 && b >= 64 && b <= 127)
	);
};

/** RFC 1918, CGNAT (Tailscale and friends) and unique-local addresses, IPv4-embedded forms included. */
export function isLanAddress(ip: string): boolean {
	const kind = isIP(ip);
	if (kind === 4) {
		const o = v4(ip);
		return o ? lanV4(o) : false;
	}
	if (kind !== 6) return false;
	const g = v6Groups(ip);
	if (!g) return false;
	if (((g[0] ?? 0) & 0xfe00) === 0xfc00) return true;
	const embedded = embeddedV4(g);
	return embedded ? lanV4(embedded) : false;
}

const metadataV4 = (o: readonly number[]): boolean => {
	const [a = 0, b = 0, c = 0, d = 0] = o;
	if (a === 169 && b === 254) return true; // link-local: AWS, GCP, Azure, DigitalOcean, OpenStack ...
	if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Alibaba Cloud
	if (a === 168 && b === 63 && c === 129 && d === 16) return true; // Azure wire server
	return a === 192 && b === 0 && c === 0 && d === 192; // Oracle Cloud
};

/**
 * Cloud instance metadata services. These stay unreachable even where private networks are allowed, because the
 * credentials behind them belong to the machine, not to the service being checked. IPv4-embedded forms included.
 */
export function isMetadataAddress(ip: string): boolean {
	const kind = isIP(ip);
	if (kind === 4) {
		const o = v4(ip);
		return o ? metadataV4(o) : false;
	}
	if (kind !== 6) return false;
	const g = v6Groups(ip);
	if (!g) return false;
	// fd00:ec2::/32 (AWS IPv6) and fe80::/10 link-local
	if (g[0] === 0xfd00 && g[1] === 0x0ec2) return true;
	if (((g[0] ?? 0) & 0xffc0) === 0xfe80) return true;
	const embedded = embeddedV4(g);
	return embedded ? metadataV4(embedded) : false;
}

/**
 * Whether a node or the control plane may open a connection to `address` on an operator's behalf. Cloud metadata
 * and link-local addresses never. Otherwise a public address always; loopback and private ranges (RFC 1918, CGNAT,
 * unique-local) only when `allowPrivate`.
 */
export function isAddressAllowed(address: string, allowPrivate: boolean): boolean {
	if (isMetadataAddress(address)) return false;
	const cls = classifyAddress(address);
	if (cls === "public") return true;
	if (!allowPrivate) return false;
	return cls === "loopback" || isLanAddress(address);
}

/**
 * The public address of a server as far as Berth knows it: the address its agent connects from, when that is a
 * public one. An IPv4-mapped IPv6 form (`::ffff:203.0.113.5`) reads as the plain IPv4 address.
 */
export function expectedAddressOf(info: Record<string, unknown>): string | null {
	const raw = info.connectedFrom;
	if (typeof raw !== "string") return null;
	const mapped = raw.toLowerCase().startsWith("::ffff:") && isIP(raw.slice(7)) === 4;
	const address = mapped ? raw.slice(7) : raw;
	return isIP(address) !== 0 && classifyAddress(address) === "public" ? address : null;
}
