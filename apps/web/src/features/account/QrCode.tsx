import QRCode from "qrcode";
import { useMemo } from "react";

/**
 * Draws the QR code as SVG rects straight from the module matrix. No data URLs or innerHTML, so it
 * works under the strict CSP. Always dark on white: scanners need the contrast.
 */
export function QrCode({ value, label }: { value: string; label: string }) {
	const { size, path } = useMemo(() => {
		const qr = QRCode.create(value, { errorCorrectionLevel: "M" });
		const n = qr.modules.size;
		const cells: string[] = [];
		for (let y = 0; y < n; y++) {
			for (let x = 0; x < n; x++) {
				if (qr.modules.get(x, y)) cells.push(`M${x} ${y}h1v1h-1z`);
			}
		}
		return { size: n, path: cells.join("") };
	}, [value]);
	const quiet = 2;
	return (
		<svg
			role="img"
			aria-label={label}
			viewBox={`${-quiet} ${-quiet} ${size + quiet * 2} ${size + quiet * 2}`}
			shapeRendering="crispEdges"
			className="size-44 rounded-lg bg-white"
		>
			<path d={path} fill="#000" />
		</svg>
	);
}
