export type CalloutKind = "tip" | "note" | "warning";

/** The minimal shape of a markdown tree node this plugin reads and writes. */
interface MdNode {
	type: string;
	value?: string;
	children?: MdNode[];
	data?: Record<string, unknown>;
}

const LABEL = /^(tip|note|warning)\s*:?\s*$/i;

/** `Tip:` / `Note` / `Warning:` (any case, colon optional) as a callout kind. */
export function calloutKind(label: string): CalloutKind | null {
	const match = LABEL.exec(label.trim());
	return match ? (match[1]?.toLowerCase() as CalloutKind) : null;
}

/**
 * The kind of callout a blockquote is, read from its first paragraph, which must open with a bold
 * label (`> **Tip:** text`). The label is removed from the paragraph.
 */
function takeLabel(quote: MdNode): CalloutKind | null {
	const paragraph = quote.children?.[0];
	if (paragraph?.type !== "paragraph") return null;
	const strong = paragraph.children?.[0];
	if (strong?.type !== "strong") return null;
	const text = strong.children?.map((c) => (c.type === "text" ? (c.value ?? "") : "")).join("");
	const kind = calloutKind(text ?? "");
	if (kind === null) return null;
	// `**Tip**: text` keeps the colon outside the bold run
	const next = paragraph.children?.[1];
	const colonOutside = !/:\s*$/.test(text ?? "") && next?.type === "text";
	paragraph.children = paragraph.children?.slice(1) ?? [];
	const first = paragraph.children[0];
	if (first?.type === "text" && first.value !== undefined) {
		first.value = first.value.replace(colonOutside ? /^\s*:\s*/ : /^\s+/, "");
		if (first.value === "") paragraph.children.shift();
	}
	return kind;
}

function visit(node: MdNode) {
	if (node.type === "blockquote") {
		const kind = takeLabel(node);
		if (kind) {
			node.data = { ...node.data, hName: "aside", hProperties: { "data-callout": kind } };
		}
	}
	for (const child of node.children ?? []) visit(child);
}

/**
 * Remark plugin: a blockquote that starts with a bold `Tip:`, `Note:` or `Warning:` becomes an
 * `<aside data-callout="tip|note|warning">` without its label, which the renderer styles as a
 * callout. Any other blockquote stays a quote.
 */
export function remarkCallouts() {
	return (tree: MdNode) => visit(tree);
}
