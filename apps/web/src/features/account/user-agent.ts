/** Short "Browser on OS" label for a session row. Display only; the raw UA is never trusted. */
export function describeUserAgent(ua: string | null | undefined): string {
	if (!ua) return "Unknown device";
	const browser = /Edg\//.test(ua)
		? "Edge"
		: /Firefox\//.test(ua)
			? "Firefox"
			: /Chrome\//.test(ua)
				? "Chrome"
				: /Safari\//.test(ua)
					? "Safari"
					: /curl\//i.test(ua)
						? "curl"
						: "Browser";
	const os = /iPhone|iPad/.test(ua)
		? "iOS"
		: /Android/.test(ua)
			? "Android"
			: /Mac OS X|Macintosh/.test(ua)
				? "macOS"
				: /Windows/.test(ua)
					? "Windows"
					: /Linux/.test(ua)
						? "Linux"
						: null;
	return os ? `${browser} on ${os}` : browser;
}
