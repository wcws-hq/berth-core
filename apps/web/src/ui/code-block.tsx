import { useMemo } from "react";
import { cn } from "@/lib/cn";
import { type Token, type TokenKind, tokenize, tokensToLines } from "./code-block-model";
import { CopyButton } from "./copy-button";

const KIND_CLASS: Record<TokenKind, string> = {
	plain: "text-muted",
	string: "text-accent/85",
	number: "text-info",
	variable: "text-info",
	keyword: "font-medium text-fg",
	key: "text-fg",
	comment: "text-faint",
};

export interface CodeBlockProps {
	code: string;
	/** json | yaml | bash | dockerfile | ts (and common aliases); anything else renders plain. */
	language?: string;
	title?: string;
	lineNumbers?: boolean;
	wrap?: boolean;
	/** Body scrolls vertically past this height. */
	maxHeight?: number | string;
	copy?: boolean;
	className?: string;
}

function Tokens({ tokens }: { tokens: readonly Token[] }) {
	let offset = 0;
	return tokens.map((token) => {
		const key = offset;
		offset += token.text.length;
		return (
			<span key={key} className={KIND_CLASS[token.kind]}>
				{token.text}
			</span>
		);
	});
}

export function CodeBlock({
	code,
	language,
	title,
	lineNumbers = false,
	wrap = false,
	maxHeight,
	copy = true,
	className,
}: CodeBlockProps) {
	const text = useMemo(() => code.replace(/\r\n?/g, "\n").replace(/\n$/, ""), [code]);
	const rows = useMemo(
		() => tokensToLines(tokenize(text, language)).map((tokens, id) => ({ id, tokens })),
		[text, language],
	);
	const hasHeader = title !== undefined || language !== undefined;
	const gutterChars = String(rows.length).length;
	const textClass = cn(
		"text-[12.5px] leading-5",
		wrap ? "break-words whitespace-pre-wrap" : "whitespace-pre",
	);

	return (
		<div
			className={cn(
				"group/code relative min-w-0 overflow-hidden rounded-lg border border-line bg-surface-1",
				className,
			)}
		>
			{hasHeader && (
				<div className="flex h-9 items-center gap-3 border-b border-line pr-1.5 pl-3">
					{title !== undefined && (
						<span className="min-w-0 truncate font-mono text-xs text-muted">{title}</span>
					)}
					{language !== undefined && <span className="eyebrow ml-auto shrink-0">{language}</span>}
					{copy && <CopyButton value={text} className={cn(language === undefined && "ml-auto")} />}
				</div>
			)}
			{!hasHeader && copy && (
				<CopyButton
					value={text}
					className="absolute top-1.5 right-1.5 z-10 bg-surface-1/80 backdrop-blur-sm"
				/>
			)}
			<section
				className="overflow-auto font-mono"
				style={maxHeight === undefined ? undefined : { maxHeight }}
				// scrollable region must be keyboard reachable
				// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region needs keyboard focus
				tabIndex={0}
				aria-label={title ?? "Code"}
			>
				{lineNumbers && wrap ? (
					<div className="py-3">
						{rows.map(({ id, tokens }) => (
							<div key={id} className="flex">
								<span
									aria-hidden
									className="num shrink-0 select-none pr-3 pl-3 text-right text-[11.5px] leading-5 text-faint/70"
									style={{ minWidth: `${gutterChars + 3}ch` }}
								>
									{id + 1}
								</span>
								<span className={cn("min-w-0 flex-1 pr-4", textClass)}>
									<Tokens tokens={tokens} />
								</span>
							</div>
						))}
					</div>
				) : (
					<div className={cn("flex py-3", wrap ? "w-full" : "w-max min-w-full")}>
						{lineNumbers && (
							<div
								aria-hidden
								className="num sticky left-0 shrink-0 select-none bg-surface-1 pr-3 pl-3 text-right text-[11.5px] leading-5 text-faint/70"
								style={{ minWidth: `${gutterChars + 3}ch` }}
							>
								{rows.map(({ id }) => (
									<div key={id}>{id + 1}</div>
								))}
							</div>
						)}
						<pre className={cn("m-0 min-w-0 flex-1", lineNumbers ? "pr-4" : "px-3", textClass)}>
							<code>
								{rows.map(({ id, tokens }) => (
									<span key={id}>
										<Tokens tokens={tokens} />
										{id < rows.length - 1 ? "\n" : null}
									</span>
								))}
							</code>
						</pre>
					</div>
				)}
			</section>
		</div>
	);
}
