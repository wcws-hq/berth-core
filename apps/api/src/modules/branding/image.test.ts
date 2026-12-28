import { deflateSync } from "node:zlib";
import { BRANDING_ASSET_MAX_BYTES } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { checkBrandingAsset, sanitizeSvg } from "./image";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const svg = (inner: string, attrs = "") =>
	Buffer.from(`<svg ${NS} viewBox="0 0 10 10"${attrs}>${inner}</svg>`);

function png(width = 16, height = 16, extra = Buffer.alloc(0)): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const head = Buffer.alloc(8);
		head.writeUInt32BE(data.length, 0);
		head.write(type, 4, "latin1");
		return Buffer.concat([head, data, Buffer.alloc(4)]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(Buffer.alloc(1 + width * 3))),
		chunk("IEND", Buffer.alloc(0)),
		extra,
	]);
}

function jpeg(width = 16, height = 16, end = true): Buffer {
	const sof = Buffer.from([
		0xff,
		0xc0,
		0x00,
		0x0b,
		0x08,
		height >> 8,
		height & 255,
		width >> 8,
		width & 255,
		0x01,
		0x01,
		0x11,
	]);
	const app0 = Buffer.from([
		0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
		0x00, 0x00,
	]);
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		app0,
		sof,
		Buffer.from([0xff, 0xda, 0x00, 0x02]),
		Buffer.from(end ? [0xff, 0xd9] : [0x00, 0x00]),
	]);
}

function webp(
	kind: "VP8X" | "VP8L" | "VP8 " = "VP8X",
	width = 16,
	height = 16,
	lengthLie = 0,
): Buffer {
	const body = Buffer.alloc(20);
	if (kind === "VP8X") {
		body.writeUIntLE(width - 1, 4, 3);
		body.writeUIntLE(height - 1, 7, 3);
	} else if (kind === "VP8L") {
		body[0] = 0x2f;
		body.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
	} else {
		body.writeUInt16LE(width, 6);
		body.writeUInt16LE(height, 8);
	}
	const chunk = Buffer.concat([
		Buffer.from(kind, "latin1"),
		Buffer.from([body.length, 0, 0, 0]),
		body,
	]);
	const out = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), chunk]);
	out.writeUInt32LE(out.length - 8 + lengthLie, 4);
	return out;
}

const refused = (bytes: Buffer) => expect(() => checkBrandingAsset(bytes)).toThrow();

describe("raster uploads", () => {
	it("accepts PNG, JPEG and WebP and decides the type from the content alone", () => {
		expect(checkBrandingAsset(png()).contentType).toBe("image/png");
		expect(checkBrandingAsset(jpeg()).contentType).toBe("image/jpeg");
		for (const kind of ["VP8X", "VP8L", "VP8 "] as const) {
			expect(checkBrandingAsset(webp(kind)).contentType).toBe("image/webp");
		}
		const checked = checkBrandingAsset(png());
		expect(checked.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(checked.bytes.equals(png())).toBe(true);
	});

	it("refuses empty, oversized and unknown files", () => {
		refused(Buffer.alloc(0));
		refused(Buffer.concat([png(), Buffer.alloc(BRANDING_ASSET_MAX_BYTES)]));
		refused(Buffer.from("GIF89a\x01\x00\x01\x00"));
		refused(Buffer.from("<!doctype html><script>alert(1)</script>"));
		refused(Buffer.from("MZ\x90\x00"));
		refused(Buffer.from([0x25, 0x50, 0x44, 0x46]));
	});

	it("refuses a PNG with data after its end, one that is cut off, and one with absurd dimensions", () => {
		refused(png(16, 16, Buffer.from("<script>alert(1)</script>")));
		refused(png().subarray(0, png().length - 20));
		refused(png().subarray(0, 40));
		refused(png(100_000, 100_000));
		refused(png(0, 16));
	});

	it("refuses a JPEG that does not end, and one with absurd dimensions", () => {
		refused(jpeg(16, 16, false));
		refused(jpeg(60_000, 60_000));
		refused(Buffer.from([0xff, 0xd8, 0xff]));
	});

	it("refuses a WebP whose declared length lies and one with absurd dimensions", () => {
		refused(webp("VP8X", 16, 16, 40));
		refused(webp("VP8X", 16, 16, -10));
		refused(webp("VP8X", 20_000, 20_000));
		refused(webp("VP8L", 16384, 16384));
	});

	it("refuses an HTML or script payload that starts with a raster signature but is not one", () => {
		refused(
			Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				Buffer.from("<script>alert(1)</script>"),
			]),
		);
		refused(
			Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("<script>alert(1)</script>")]),
		);
		refused(
			Buffer.concat([
				Buffer.from("RIFF\x10\x00\x00\x00WEBP"),
				Buffer.from("<script>alert(1)</script>"),
			]),
		);
	});
});

describe("SVG uploads", () => {
	it("accepts a plain logo and rewrites it from the parsed tree", () => {
		const input = Buffer.from(
			`<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Generator: some editor -->
<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64" viewBox="0 0 64 64">
  <title>Acme &amp; Co</title>
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3ddc97"/><stop offset="1" stop-color="#0af"/></linearGradient></defs>
  <g fill="url(#g)" opacity="0.9"><path d="M4 4h56v56H4z" style="stroke:#000;stroke-width:2"/><use xlink:href="#shape"/><circle id="shape" cx="32" cy="32" r="8"/></g>
  <text x="4" y="60" font-family="sans-serif">Hi &lt;there&gt;</text>
</svg>`,
		);
		const checked = checkBrandingAsset(input);
		expect(checked.contentType).toBe("image/svg+xml");
		const out = checked.bytes.toString("utf8");
		expect(out.startsWith(`<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"`)).toBe(true);
		expect(out).toContain("<title>Acme &amp; Co</title>");
		expect(out).toContain("Hi &lt;there&gt;");
		expect(out).not.toContain("<!--");
		expect(out).not.toContain("<?xml");
		// Sanitizing the output again changes nothing.
		expect(sanitizeSvg(checked.bytes).toString("utf8")).toBe(out);
	});

	it("keeps an SVG that starts with a byte order mark", () => {
		expect(() =>
			sanitizeSvg(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), svg("<path d='M0 0'/>")])),
		).not.toThrow();
	});

	const attacks: [string, Buffer | string][] = [
		["a script element", svg("<script>alert(1)</script>")],
		["a script element in upper case", svg("<SCRIPT>alert(1)</SCRIPT>")],
		[
			"a script element with a namespace prefix",
			svg('<svg:script xmlns:svg="http://www.w3.org/2000/svg">alert(1)</svg:script>'),
		],
		["an XHTML script", svg('<script xmlns="http://www.w3.org/1999/xhtml">alert(1)</script>')],
		["a split script tag", svg("<scr<script>ipt>alert(1)</scr</script>ipt>")],
		["an onload handler", `<svg ${NS} onload="alert(1)"></svg>`],
		["an upper case handler", `<svg ${NS} ONLOAD="alert(1)"></svg>`],
		["an onclick on a child", svg('<rect width="1" height="1" onclick="alert(1)"/>')],
		["an onfocus with odd spacing", svg('<rect width="1"\n\tonfocus\n=\n"alert(1)"/>')],
		[
			"a foreignObject",
			svg(
				'<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></div></foreignObject>',
			),
		],
		["a foreignObject in mixed case", svg("<foreignobject></foreignobject>")],
		[
			"a javascript link",
			svg('<a xlink:href="javascript:alert(1)"><rect width="1" height="1"/></a>'),
		],
		["a javascript href on use", svg('<use href="javascript:alert(1)"/>')],
		["an entity encoded javascript href", svg('<use href="&#106;avascript:alert(1)"/>')],
		[
			"a javascript value hidden in a presentation attribute",
			svg('<rect fill="jav&#x61;script:alert(1)"/>'),
		],
		["an external use reference", svg('<use href="https://evil.example/x.svg#a"/>')],
		["a protocol relative use reference", svg('<use href="//evil.example/x.svg#a"/>')],
		["a data URI use reference", svg('<use xlink:href="data:image/svg+xml;base64,PHN2Zy8+"/>')],
		["an external image", svg('<image href="https://evil.example/x.png" width="1" height="1"/>')],
		["an embedded image", svg('<image href="data:image/png;base64,AAAA" width="1" height="1"/>')],
		["an external fill", svg('<rect fill="url(https://evil.example/x.svg#a)"/>')],
		["an external fill with quotes", svg(`<rect fill="url('https://evil.example/x')"/>`)],
		["an external clip path", svg('<rect clip-path="url(//evil.example/c.svg#c)"/>')],
		["an external url hidden by spacing", svg('<rect fill="URL (  http://evil.example/x)"/>')],
		["a style element", svg("<style>rect{fill:red}</style>")],
		[
			"a style element with an import",
			svg("<style>@import url(https://evil.example/x.css);</style>"),
		],
		[
			"a style attribute with an external url",
			svg('<rect style="fill:url(https://evil.example/x)"/>'),
		],
		[
			"a style attribute with an import",
			svg("<rect style=\"@import 'https://evil.example/x.css'\"/>"),
		],
		["a style attribute with an expression", svg('<rect style="width:expression(alert(1))"/>')],
		[
			"a style attribute with an escape",
			svg('<rect style="background:\\75rl(https://evil.example)"/>'),
		],
		[
			"a style attribute with a data url",
			svg('<rect style="fill:url(data:image/svg+xml;base64,AAAA)"/>'),
		],
		[
			"an animate that sets a link",
			svg('<a><animate attributeName="href" values="javascript:alert(1)"/></a>'),
		],
		["a set element", svg('<set attributeName="onmouseover" to="alert(1)"/>')],
		["an iframe", svg('<iframe src="https://evil.example"/>')],
		["an embed", svg('<embed src="https://evil.example"/>')],
		[
			"a filter that fetches an image",
			svg('<filter id="f"><feImage href="https://evil.example/x.png"/></filter>'),
		],
		[
			"a document type with an external entity",
			'<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&xxe;</svg>',
		],
		[
			"a document type alone",
			'<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"/>',
		],
		[
			"an entity bomb",
			'<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]><svg xmlns="http://www.w3.org/2000/svg"><text>&lol2;</text></svg>',
		],
		["an undeclared entity", svg("<text>&nbsp;</text>")],
		["a CDATA section", svg("<text><![CDATA[<script>alert(1)</script>]]></text>")],
		[
			"a processing instruction",
			`<?xml-stylesheet href="https://evil.example/x.css"?><svg ${NS}/>`,
		],
		[
			"an XML declaration with an odd encoding",
			`<?xml version="1.0" encoding="UTF-7"?><svg ${NS}/>`,
		],
		["text where none belongs", svg("<g>hello</g>")],
		["a namespace that is not SVG", '<svg xmlns="http://www.w3.org/1999/xhtml"/>'],
		["a second namespace", `<svg ${NS} xmlns:x="http://evil.example/"/>`],
		[
			"editor metadata in another namespace",
			`<svg ${NS} xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" inkscape:version="1"/>`,
		],
		["a class attribute", svg('<rect class="a" width="1"/>')],
		["a repeated attribute", svg('<rect width="1" width="2"/>')],
		["a root that is not svg", '<html xmlns="http://www.w3.org/2000/svg"/>'],
		["content after the root", `<svg ${NS}/><svg ${NS}/>`],
		["an unclosed element", `<svg ${NS}><g>`],
		["a mismatched close", `<svg ${NS}><g></svg></g>`],
		["an angle bracket in an attribute", svg('<rect fill="<script>"/>')],
		["a bad id", svg('<rect id="a b"/>')],
		["a reference with a path", svg('<use href="#a/../../x"/>')],
		["a control character in text", svg("<text>a\u0001b</text>")],
		["an invalid character reference", svg("<text>&#1;</text>")],
		["nothing at all", ""],
		["plain text", "hello"],
	];
	it.each(attacks)("refuses %s", (_name, input) => {
		expect(() =>
			checkBrandingAsset(typeof input === "string" ? Buffer.from(input) : input),
		).toThrow();
	});

	it("refuses bytes that are not UTF-8, deep nesting, too many elements and oversized input", () => {
		expect(() =>
			checkBrandingAsset(
				Buffer.concat([
					Buffer.from(`<svg ${NS}><title>`),
					Buffer.from([0xff, 0xfe, 0xfd]),
					Buffer.from("</title></svg>"),
				]),
			),
		).toThrow();
		expect(() => checkBrandingAsset(svg("<g>".repeat(40) + "</g>".repeat(40)))).toThrow(/deeply/);
		expect(() => checkBrandingAsset(svg("<rect/>".repeat(2500)))).toThrow(/too many/);
		expect(() => checkBrandingAsset(svg(`<path d="${"M0 0".repeat(80_000)}"/>`))).toThrow();
	});

	it("never lets a refused marker through in what it does accept", () => {
		const out = sanitizeSvg(
			svg('<g id="a" fill="url(#b)"><title>on&lt;script&gt;</title><path d="M0 0 L1 1"/></g>'),
		).toString("utf8");
		expect(out).not.toMatch(/<script|javascript:|foreignObject|<style|@import|evil/i);
		expect(out).toContain("&lt;script&gt;");
	});
});
