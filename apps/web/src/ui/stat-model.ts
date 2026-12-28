export interface StatDelta {
	value: number;
	unit?: string;
	/** Which direction is an improvement. Defaults to "up". */
	goodWhen?: "up" | "down";
}

export type DeltaDirection = "up" | "down" | "flat";
export type DeltaTone = "success" | "danger" | "muted";

export interface DeltaView {
	direction: DeltaDirection;
	tone: DeltaTone;
	/** Magnitude with unit, sign carried by the arrow: "4.2%", "12ms". */
	text: string;
}

export function formatDelta({ value, unit = "%", goodWhen = "up" }: StatDelta): DeltaView {
	const direction: DeltaDirection = value > 0 ? "up" : value < 0 ? "down" : "flat";
	const magnitude = Math.abs(value).toLocaleString("en-US", { maximumFractionDigits: 1 });
	const tone: DeltaTone =
		direction === "flat" ? "muted" : direction === goodWhen ? "success" : "danger";
	return { direction, tone, text: `${magnitude}${unit}` };
}

/** Plain-text rendering of a numeric stat, used for assistive tech next to the animated count. */
export function formatStatValue(value: number, decimals?: number, prefix = ""): string {
	const text = value.toLocaleString("en-US", {
		minimumFractionDigits: decimals,
		maximumFractionDigits: decimals ?? 20,
	});
	return `${prefix}${text}`;
}
