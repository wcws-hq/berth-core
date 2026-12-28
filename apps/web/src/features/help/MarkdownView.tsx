import { ArrowSquareOut } from "@phosphor-icons/react";
import {
	Children,
	type ComponentProps,
	createContext,
	isValidElement,
	type ReactNode,
	useContext,
	useMemo,
} from "react";
import Markdown, { type Components } from "react-markdown";
import { Link } from "react-router";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/cn";
import { CodeBlock } from "@/ui/code-block";
import { remarkCallouts } from "./callouts";
import { extractHeadings, guideRoute, resolveLink } from "./guide-text";
import { HelpCallout, isCalloutKind } from "./HelpCallout";

const LINK_CLASS =
	"rounded-xs text-accent underline decoration-accent/40 underline-offset-4 transition-colors hover:decoration-accent focus-ring";

const STEP_LIST = [
	"my-6 flex flex-col gap-5 [counter-reset:step]",
	"[&>li]:relative [&>li]:min-h-7 [&>li]:pl-11 [&>li]:[counter-increment:step]",
	"[&>li]:before:absolute [&>li]:before:top-px [&>li]:before:left-0 [&>li]:before:grid [&>li]:before:size-7 [&>li]:before:place-items-center",
	"[&>li]:before:rounded-full [&>li]:before:border [&>li]:before:border-accent-line [&>li]:before:bg-accent-soft",
	"[&>li]:before:text-[13px] [&>li]:before:font-medium [&>li]:before:text-accent [&>li]:before:content-[counter(step)]",
	"[&>li:not(:last-child)]:after:absolute [&>li:not(:last-child)]:after:top-9 [&>li:not(:last-child)]:after:-bottom-4 [&>li:not(:last-child)]:after:left-[13px] [&>li:not(:last-child)]:after:w-px [&>li:not(:last-child)]:after:bg-line-strong [&>li:not(:last-child)]:after:content-['']",
	"[&_li>p]:my-0 [&_li>p+p]:mt-2",
].join(" ");

const HEADING_CLASS = {
	h2: "mt-10 mb-3 border-t pt-8 text-xl font-semibold tracking-tight text-fg first:mt-0 first:border-t-0 first:pt-0",
	h3: "mt-7 mb-2 text-base font-semibold tracking-tight text-fg",
	h4: "mt-5 mb-1.5 text-sm font-semibold text-fg",
} as const;

interface MarkdownEnv {
	/** Anchor id of each heading, by the line it starts on in the body. */
	idByLine: ReadonlyMap<number, string>;
	/** The section of the guide, so `./other.md` and `../apps/x.md` links resolve. */
	section: string;
	hasGuide: (section: string, slug: string) => boolean;
}

const MarkdownContext = createContext<MarkdownEnv>({
	idByLine: new Map(),
	section: "",
	hasGuide: () => false,
});

type HeadingProps = ComponentProps<"h2"> & {
	node?: { position?: { start: { line: number } } };
};

function Heading({ tag: Tag, node, children }: HeadingProps & { tag: keyof typeof HEADING_CLASS }) {
	const { idByLine } = useContext(MarkdownContext);
	const id = node?.position ? idByLine.get(node.position.start.line) : undefined;
	return (
		<Tag id={id} className={cn("group/heading scroll-mt-20", HEADING_CLASS[Tag])}>
			{children}
			{id ? (
				<a
					href={`#${id}`}
					aria-label="Link to this section"
					className="ml-2 rounded-xs text-faint opacity-0 transition-opacity group-hover/heading:opacity-100 focus-visible:opacity-100 focus-ring max-sm:hidden"
				>
					#
				</a>
			) : null}
		</Tag>
	);
}

function GuideLink({ href, children }: ComponentProps<"a">) {
	const { section, hasGuide } = useContext(MarkdownContext);
	if (href === undefined) return <>{children}</>;
	const target = resolveLink(href, { section });
	switch (target.kind) {
		case "guide":
			// a guide that is not there yet reads as plain text, not as a dead link
			return hasGuide(target.section, target.slug) ? (
				<Link to={guideRoute(target.section, target.slug, target.hash)} className={LINK_CLASS}>
					{children}
				</Link>
			) : (
				<span>{children}</span>
			);
		case "anchor":
			return (
				<a href={`#${target.hash}`} className={LINK_CLASS}>
					{children}
				</a>
			);
		case "app":
			return (
				<Link to={target.path} className={LINK_CLASS}>
					{children}
				</Link>
			);
		case "external":
			return (
				<a href={target.href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
					{children}
					<ArrowSquareOut aria-hidden className="mb-0.5 ml-0.5 inline size-3" />
					<span className="sr-only"> (opens in a new tab)</span>
				</a>
			);
		default:
			return <span>{children}</span>;
	}
}

function codeOf(children: ReactNode): { code: string; language: string | undefined } | null {
	const child = Children.toArray(children)[0];
	if (!isValidElement(child)) return null;
	const props: unknown = child.props;
	if (typeof props !== "object" || props === null) return null;
	const className =
		"className" in props && typeof props.className === "string" ? props.className : "";
	const content = "children" in props ? Children.toArray(props.children as ReactNode) : [];
	return { code: content.join(""), language: /language-(\S+)/.exec(className)?.[1] };
}

const COMPONENTS: Components = {
	h1: (props) => <Heading tag="h2" {...props} />,
	h2: (props) => <Heading tag="h2" {...props} />,
	h3: (props) => <Heading tag="h3" {...props} />,
	h4: (props) => <Heading tag="h4" {...props} />,
	a: GuideLink,
	p: ({ children }) => <p className="my-3.5">{children}</p>,
	ul: ({ children }) => (
		<ul className="my-4 flex list-disc flex-col gap-1.5 pl-5 marker:text-faint [&_li>p]:my-0">
			{children}
		</ul>
	),
	ol: ({ children, start }) => (
		<ol
			className={STEP_LIST}
			style={start !== undefined && start !== 1 ? { counterReset: `step ${start - 1}` } : undefined}
		>
			{children}
		</ol>
	),
	strong: ({ children }) => <strong className="font-semibold text-fg">{children}</strong>,
	code: ({ children }) => (
		<code className="rounded border border-line bg-surface-2 px-1 py-px font-mono text-[0.86em] break-words text-fg">
			{children}
		</code>
	),
	pre: ({ children }) => {
		const block = codeOf(children);
		return block ? (
			<CodeBlock code={block.code} language={block.language} className="my-5" />
		) : (
			<pre>{children}</pre>
		);
	},
	blockquote: ({ children }) => (
		<blockquote className="my-5 border-l-2 border-line-strong pl-4 text-muted [&>p]:my-0">
			{children}
		</blockquote>
	),
	aside: (props) => {
		const kind = "data-callout" in props ? props["data-callout"] : undefined;
		return isCalloutKind(kind) ? (
			<HelpCallout kind={kind}>{props.children}</HelpCallout>
		) : (
			<aside>{props.children}</aside>
		);
	},
	hr: () => <hr className="my-8 border-t" />,
	table: ({ children }) => (
		<div className="my-5 overflow-x-auto rounded-lg border">
			<table className="w-full min-w-[28rem] border-collapse text-left text-[13.5px]">
				{children}
			</table>
		</div>
	),
	th: ({ children }) => (
		<th className="border-b bg-surface-1 px-3 py-2 font-medium text-fg">{children}</th>
	),
	td: ({ children }) => (
		<td className="border-b px-3 py-2 align-top last:border-b-0">{children}</td>
	),
	img: ({ src, alt }) => (
		<img
			src={src}
			alt={alt ?? ""}
			loading="lazy"
			decoding="async"
			className="my-5 h-auto max-w-full rounded-lg border"
		/>
	),
};

export interface MarkdownViewProps {
	body: string;
	section: string;
	/** Whether a guide exists; links to ones that do not read as plain text. */
	hasGuide: (section: string, slug: string) => boolean;
	className?: string;
}

const REMARK_PLUGINS = [remarkGfm, remarkCallouts];

/**
 * Renders a guide. Raw HTML in the markdown is dropped, never injected, and unsafe link schemes
 * are removed by the renderer. Callout blockquotes, numbered steps, code blocks with a copy
 * button and links between guides get the app's own styling.
 */
export function MarkdownView({ body, section, hasGuide, className }: MarkdownViewProps) {
	const env = useMemo<MarkdownEnv>(
		() => ({
			idByLine: new Map(extractHeadings(body).map((h) => [h.line, h.id])),
			section,
			hasGuide,
		}),
		[body, section, hasGuide],
	);
	return (
		<MarkdownContext.Provider value={env}>
			<div className={cn("min-w-0 text-[15px] leading-7 text-fg/85", className)}>
				<Markdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS} skipHtml>
					{body}
				</Markdown>
			</div>
		</MarkdownContext.Provider>
	);
}
