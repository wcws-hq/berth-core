import { createHash } from "node:crypto";
import { AppError, BRANDING_ASSET_MAX_BYTES, type BrandingAssetType } from "@wcws/shared";

/**
 * Validation of an uploaded logo or favicon. The bytes are never trusted: the type comes from the content (magic bytes
 * and a structural check), never from a file name or a declared type, rasters are bounded in size and dimensions, and an
 * SVG is parsed with a strict allowlist parser and written out again from the parsed tree. Anything outside the
 * allowlist is refused rather than repaired: an element, an attribute, a link or a style that could run code or fetch
 * something is a reason to say no.
 */

const MAX_DIMENSION = 4096;
const MAX_SVG_ELEMENTS = 2000;
const MAX_SVG_DEPTH = 24;
const MAX_ATTRIBUTE_CHARS = 20_000;
const MAX_TEXT_CHARS = 2000;

export type CheckedAsset = {
	contentType: BrandingAssetType;
	bytes: Buffer;
	sha256: string;
};

const bad = (message: string): AppError => new AppError("BAD_REQUEST", message);

const sha256Hex = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/* ------------------------------------------------------------------ rasters */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function checkDimensions(width: number, height: number): void {
	if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
		throw bad(`The image must be at most ${MAX_DIMENSION} by ${MAX_DIMENSION} pixels.`);
	}
}

function checkPng(bytes: Buffer): void {
	// 8 signature bytes, then chunks of length(4) type(4) data crc(4); IHDR first, IEND last with nothing after it.
	if (
		bytes.length < 8 + 25 + 12 ||
		bytes.toString("latin1", 12, 16) !== "IHDR" ||
		bytes.readUInt32BE(8) !== 13
	) {
		throw bad("The file is not a valid PNG image.");
	}
	checkDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
	let offset = 8;
	while (offset + 12 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const type = bytes.toString("latin1", offset + 4, offset + 8);
		const next = offset + 12 + length;
		if (next > bytes.length) break;
		if (type === "IEND") {
			if (next !== bytes.length) throw bad("The PNG has data after its end.");
			return;
		}
		offset = next;
	}
	throw bad("The file is not a complete PNG image.");
}

function checkJpeg(bytes: Buffer): void {
	if (bytes.length < 4 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
		throw bad("The file is not a complete JPEG image.");
	}
	let offset = 2;
	while (offset + 4 <= bytes.length) {
		if (bytes[offset] !== 0xff) break;
		const marker = bytes[offset + 1] ?? 0;
		if (marker === 0xff) {
			offset += 1;
			continue;
		}
		if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
			offset += 2;
			continue;
		}
		const length = bytes.readUInt16BE(offset + 2);
		// Start-of-frame markers (not DHT 0xC4, JPG 0xC8, DAC 0xCC) carry the dimensions.
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			if (offset + 9 > bytes.length) break;
			checkDimensions(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
			return;
		}
		if (marker === 0xda) break;
		offset += 2 + length;
	}
	throw bad("The file is not a valid JPEG image.");
}

function checkWebp(bytes: Buffer): void {
	if (bytes.length < 30 || bytes.readUInt32LE(4) + 8 !== bytes.length) {
		throw bad("The file is not a valid WebP image.");
	}
	const chunk = bytes.toString("latin1", 12, 16);
	if (chunk === "VP8X") {
		checkDimensions(1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3));
	} else if (chunk === "VP8L" && bytes[20] === 0x2f) {
		const bits = bytes.readUInt32LE(21);
		checkDimensions((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
	} else if (chunk === "VP8 ") {
		checkDimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
	} else {
		throw bad("The file is not a valid WebP image.");
	}
}

/* ------------------------------------------------------------------ svg */

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const TEXT_ELEMENTS = new Set(["text", "tspan", "title", "desc"]);
const ELEMENTS = new Set([
	"svg",
	"g",
	"defs",
	"symbol",
	"use",
	"path",
	"rect",
	"circle",
	"ellipse",
	"line",
	"polyline",
	"polygon",
	"linearGradient",
	"radialGradient",
	"stop",
	"clipPath",
	"mask",
	...TEXT_ELEMENTS,
]);

const ATTRIBUTES = new Set([
	"id",
	"data-name",
	"version",
	"viewBox",
	"preserveAspectRatio",
	"width",
	"height",
	"x",
	"y",
	"dx",
	"dy",
	"cx",
	"cy",
	"r",
	"rx",
	"ry",
	"fx",
	"fy",
	"x1",
	"y1",
	"x2",
	"y2",
	"d",
	"points",
	"transform",
	"fill",
	"fill-opacity",
	"fill-rule",
	"clip-rule",
	"clip-path",
	"mask",
	"opacity",
	"display",
	"visibility",
	"color",
	"stroke",
	"stroke-width",
	"stroke-opacity",
	"stroke-linecap",
	"stroke-linejoin",
	"stroke-miterlimit",
	"stroke-dasharray",
	"stroke-dashoffset",
	"offset",
	"stop-color",
	"stop-opacity",
	"gradientUnits",
	"gradientTransform",
	"spreadMethod",
	"clipPathUnits",
	"maskUnits",
	"maskContentUnits",
	"font-family",
	"font-size",
	"font-weight",
	"font-style",
	"text-anchor",
	"dominant-baseline",
	"letter-spacing",
	"role",
	"aria-label",
	"aria-hidden",
	"focusable",
]);

const HREF_ATTRIBUTES = new Set(["href", "xlink:href"]);
const HREF_ELEMENTS = new Set(["use", "linearGradient", "radialGradient"]);
const FRAGMENT_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]{0,100}$/;
const ID_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,100}$/;
const LOCAL_URL_RE =
	/url\(\s*(?:'#[A-Za-z_][\w.:-]*'|"#[A-Za-z_][\w.:-]*"|#[A-Za-z_][\w.:-]*)\s*\)/gi;
/** A C0 control other than tab, line feed and carriage return, or DEL. */
function hasControlCharacter(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if ((code < 0x20 && code !== 9 && code !== 10 && code !== 13) || code === 0x7f) return true;
	}
	return false;
}
const DANGEROUS_RE = /javascript\s*:|vbscript\s*:|data\s*:|@import|expression\s*\(|[<\\]/i;
const STYLE_RE = /^[A-Za-z0-9\s:;,.#%()\-_'"/]*$/;

type SvgNode = { name: string; attributes: [string, string][]; children: (SvgNode | string)[] };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]+);/g, (_m, body: string) => {
		if (body.startsWith("#")) {
			const code =
				body[1] === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			if (
				code === 9 ||
				code === 10 ||
				code === 13 ||
				(code >= 0x20 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff))
			) {
				return String.fromCodePoint(code);
			}
			throw bad("The SVG contains an invalid character reference.");
		}
		const known = ENTITIES[body];
		if (known === undefined) throw bad("The SVG uses an entity it is not allowed to use.");
		return known;
	});
}

function checkValue(value: string): void {
	if (value.length > MAX_ATTRIBUTE_CHARS || hasControlCharacter(value))
		throw bad("The SVG has an attribute value that is not allowed.");
	if (DANGEROUS_RE.test(value))
		throw bad("The SVG has an attribute that could run code or load something.");
	if (/url\s*\(/i.test(value.replace(LOCAL_URL_RE, ""))) {
		throw bad(
			"The SVG refers to something outside itself. Only references to elements inside the file are allowed.",
		);
	}
}

function checkAttribute(element: string, name: string, value: string): void {
	if (HREF_ATTRIBUTES.has(name)) {
		if (!HREF_ELEMENTS.has(element) || !FRAGMENT_RE.test(value)) {
			throw bad(
				"The SVG links to something outside itself. Only #references to elements inside the file are allowed.",
			);
		}
		return;
	}
	if (name === "style") {
		if (!STYLE_RE.test(value)) throw bad("The SVG has a style attribute that is not allowed.");
		checkValue(value);
		return;
	}
	if (name === "id") {
		if (!ID_RE.test(value)) throw bad("The SVG has an id that is not allowed.");
		return;
	}
	if (!ATTRIBUTES.has(name)) {
		throw bad(
			/^on/i.test(name)
				? "The SVG has an event handler attribute."
				: `The SVG uses the attribute "${name.slice(0, 40)}", which is not allowed. Export a plain SVG without editor metadata or style classes.`,
		);
	}
	checkValue(value);
}

class SvgParser {
	private i = 0;
	private elements = 0;

	constructor(private readonly src: string) {}

	parseDocument(): SvgNode {
		this.skipProlog();
		this.skipSpaceAndComments();
		const root = this.element(0);
		this.skipSpaceAndComments();
		if (this.i !== this.src.length) throw bad("The SVG has content after its root element.");
		if (root.name !== "svg") throw bad("The file is not an SVG image.");
		return root;
	}

	private skipProlog(): void {
		this.skipSpace();
		if (this.src.startsWith("<?xml", this.i)) {
			const match =
				/^<\?xml\s+version="1\.[01]"(?:\s+encoding="[Uu][Tt][Ff]-8")?(?:\s+standalone="(?:yes|no)")?\s*\?>/.exec(
					this.src.slice(this.i, this.i + 200),
				);
			if (!match) throw bad("The SVG has an XML declaration that is not allowed.");
			this.i += match[0].length;
		}
	}

	private skipSpace(): void {
		while (this.i < this.src.length && /\s/.test(this.src[this.i] ?? "")) this.i++;
	}

	private skipSpaceAndComments(): void {
		for (;;) {
			this.skipSpace();
			if (!this.src.startsWith("<!--", this.i)) return;
			const end = this.src.indexOf("-->", this.i + 4);
			if (end < 0) throw bad("The SVG has a comment that never ends.");
			this.i = end + 3;
		}
	}

	private element(depth: number): SvgNode {
		if (depth > MAX_SVG_DEPTH) throw bad("The SVG is nested too deeply.");
		if (++this.elements > MAX_SVG_ELEMENTS) throw bad("The SVG has too many elements.");
		const open = /^<([A-Za-z][A-Za-z0-9:]*)/.exec(this.src.slice(this.i, this.i + 64));
		if (!open?.[1]) throw bad("The SVG is not well formed.");
		const name = open[1];
		if (!ELEMENTS.has(name)) {
			throw bad(
				name.toLowerCase() === "script"
					? "The SVG contains a script."
					: name.toLowerCase() === "foreignobject"
						? "The SVG contains a foreignObject."
						: `The SVG uses the element "${name.slice(0, 40)}", which is not allowed.`,
			);
		}
		this.i += open[0].length;
		const attributes: [string, string][] = [];
		const seen = new Set<string>();
		for (;;) {
			this.skipSpace();
			if (this.src.startsWith("/>", this.i)) {
				this.i += 2;
				return { name, attributes, children: [] };
			}
			if (this.src[this.i] === ">") {
				this.i++;
				break;
			}
			const attr = /^([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/.exec(
				this.src.slice(this.i, this.i + MAX_ATTRIBUTE_CHARS + 200),
			);
			if (!attr?.[1]) throw bad("The SVG is not well formed.");
			this.i += attr[0].length;
			const attrName = attr[1];
			if (seen.has(attrName)) throw bad("The SVG repeats an attribute.");
			seen.add(attrName);
			const value = decodeEntities(attr[2] ?? attr[3] ?? "");
			if (attrName === "xmlns") {
				if (name !== "svg" || value !== SVG_NS)
					throw bad("The SVG declares a namespace that is not allowed.");
			} else if (attrName === "xmlns:xlink") {
				if (name !== "svg" || value !== XLINK_NS)
					throw bad("The SVG declares a namespace that is not allowed.");
			} else if (attrName === "xml:space") {
				if (value !== "preserve" && value !== "default")
					throw bad("The SVG has an attribute value that is not allowed.");
				attributes.push([attrName, value]);
			} else {
				checkAttribute(name, attrName, value);
				attributes.push([attrName, value]);
			}
		}
		const children: (SvgNode | string)[] = [];
		const closing = new RegExp(`^</${name}\\s*>`);
		for (;;) {
			if (this.i >= this.src.length) throw bad("The SVG is not well formed.");
			if (this.src.startsWith("</", this.i)) {
				const match = closing.exec(this.src.slice(this.i, this.i + name.length + 16));
				if (!match) throw bad("The SVG is not well formed.");
				this.i += match[0].length;
				return { name, attributes, children };
			}
			if (this.src.startsWith("<!--", this.i)) {
				this.skipSpaceAndComments();
				continue;
			}
			if (this.src.startsWith("<!", this.i) || this.src.startsWith("<?", this.i)) {
				throw bad(
					"The SVG contains a declaration, CDATA section or processing instruction, which are not allowed.",
				);
			}
			if (this.src[this.i] === "<") {
				children.push(this.element(depth + 1));
				continue;
			}
			const end = this.src.indexOf("<", this.i);
			if (end < 0) throw bad("The SVG is not well formed.");
			const raw = this.src.slice(this.i, end);
			this.i = end;
			if (raw.includes("]]>")) throw bad("The SVG is not well formed.");
			const text = decodeEntities(raw);
			if (text.trim() === "") continue;
			if (!TEXT_ELEMENTS.has(name)) throw bad("The SVG has text where none is allowed.");
			if (text.length > MAX_TEXT_CHARS || hasControlCharacter(text))
				throw bad("The SVG has text that is not allowed.");
			children.push(text);
		}
	}
}

const escapeText = (s: string): string =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttribute = (s: string): string => escapeText(s).replace(/"/g, "&quot;");

function serialize(node: SvgNode, root: boolean, usesXlink: boolean): string {
	const attributes = node.attributes.map(([k, v]) => ` ${k}="${escapeAttribute(v)}"`).join("");
	const namespaces = root
		? ` xmlns="${SVG_NS}"${usesXlink ? ` xmlns:xlink="${XLINK_NS}"` : ""}`
		: "";
	if (node.children.length === 0) return `<${node.name}${namespaces}${attributes}/>`;
	const inner = node.children
		.map((c) => (typeof c === "string" ? escapeText(c) : serialize(c, false, usesXlink)))
		.join("");
	return `<${node.name}${namespaces}${attributes}>${inner}</${node.name}>`;
}

function usesXlinkHref(node: SvgNode): boolean {
	return (
		node.attributes.some(([k]) => k === "xlink:href") ||
		node.children.some((c) => typeof c !== "string" && usesXlinkHref(c))
	);
}

/** Parse, check and rewrite an SVG. The result is the parsed tree serialized again, never the input text. */
export function sanitizeSvg(bytes: Buffer): Buffer {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw bad("The SVG is not valid UTF-8 text.");
	}
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
	const root = new SvgParser(text).parseDocument();
	const out = Buffer.from(serialize(root, true, usesXlinkHref(root)), "utf8");
	if (out.length > BRANDING_ASSET_MAX_BYTES) throw bad("The SVG is too large.");
	return out;
}

/* ------------------------------------------------------------------ entry */

/** The type of a file from its first bytes, or null. SVG is recognized by what it is not: it has no binary signature. */
function sniffRaster(bytes: Buffer): "image/png" | "image/jpeg" | "image/webp" | null {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
		return "image/jpeg";
	if (
		bytes.length >= 12 &&
		bytes.toString("latin1", 0, 4) === "RIFF" &&
		bytes.toString("latin1", 8, 12) === "WEBP"
	) {
		return "image/webp";
	}
	return null;
}

/**
 * Check an upload and return the bytes to store and the type to serve. The type is decided here, from the content alone.
 */
export function checkBrandingAsset(bytes: Buffer): CheckedAsset {
	if (bytes.length === 0) throw bad("The file is empty.");
	if (bytes.length > BRANDING_ASSET_MAX_BYTES) {
		throw bad(`The file is larger than ${BRANDING_ASSET_MAX_BYTES / 1024} KiB.`);
	}
	const raster = sniffRaster(bytes);
	if (raster === "image/png") checkPng(bytes);
	else if (raster === "image/jpeg") checkJpeg(bytes);
	else if (raster === "image/webp") checkWebp(bytes);
	if (raster) return { contentType: raster, bytes, sha256: sha256Hex(bytes) };
	const svg = sanitizeSvg(bytes);
	return { contentType: "image/svg+xml", bytes: svg, sha256: sha256Hex(svg) };
}
