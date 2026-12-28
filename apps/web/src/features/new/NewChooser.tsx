import {
	ArrowRight,
	Database,
	GitBranch,
	type Icon,
	Package,
	Plus,
	SquaresFour,
} from "@phosphor-icons/react";
import { createContext, type ReactNode, use, useCallback, useMemo, useState } from "react";
import { Link } from "react-router";
import { useCan } from "@/features/org/use-me";
import { cn } from "@/lib/cn";
import { Button, type ButtonProps } from "@/ui/button";
import { Dialog, DialogContent } from "@/ui/dialog";
import { newPath } from "./new-paths";

type PermissionNeeded = "service:create" | "template:deploy";

interface Option {
	id: "git" | "image" | "database" | "template";
	title: string;
	description: string;
	icon: Icon;
	needs: PermissionNeeded;
	needsWords: string;
}

const OPTIONS: readonly Option[] = [
	{
		id: "git",
		title: "App from a Git repository",
		description: "Pick a repository on GitHub and we build and run it for you.",
		icon: GitBranch,
		needs: "service:create",
		needsWords: "create apps",
	},
	{
		id: "image",
		title: "App from a Docker image",
		description: "Run a ready-made image from Docker Hub or your own registry.",
		icon: Package,
		needs: "service:create",
		needsWords: "create apps",
	},
	{
		id: "database",
		title: "Database",
		description: "PostgreSQL, MySQL, MariaDB, MongoDB or Redis, set up in one click.",
		icon: Database,
		needs: "service:create",
		needsWords: "create databases",
	},
	{
		id: "template",
		title: "Template",
		description: "Start from a ready-made setup such as WordPress, Ghost or Plausible.",
		icon: SquaresFour,
		needs: "template:deploy",
		needsWords: "deploy templates",
	},
];

/** Where to put a new thing: the project and environment of the page the button was pressed on. */
export interface NewTarget {
	projectId?: string;
	environmentId?: string;
}

/** The four big cards. Each is a real link, so it can be opened in a new tab. */
export function NewCards({
	target,
	onPick,
	className,
}: {
	target?: NewTarget;
	onPick?: () => void;
	className?: string;
}) {
	const can = useCan();
	return (
		<ul className={cn("grid gap-3 sm:grid-cols-2", className)}>
			{OPTIONS.map((o) => {
				const allowed = !can.loaded || can(o.needs);
				const body = (
					<>
						<span className="grid size-10 shrink-0 place-items-center rounded-lg border border-line-strong bg-surface-2 text-accent transition-colors group-hover:border-accent-line group-hover:bg-accent-soft">
							<o.icon aria-hidden className="size-5" />
						</span>
						<span className="min-w-0 flex-1">
							<span className="block text-[14px] font-medium text-fg">{o.title}</span>
							<span className="mt-0.5 block text-[13px] leading-snug text-muted">
								{allowed ? o.description : `You need permission to ${o.needsWords}.`}
							</span>
						</span>
						{allowed ? (
							<ArrowRight
								aria-hidden
								className="mt-1 size-4 shrink-0 text-faint transition-[transform,color] group-hover:translate-x-0.5 group-hover:text-accent motion-reduce:transition-none"
							/>
						) : null}
					</>
				);
				const shell =
					"group flex items-start gap-4 rounded-xl border border-line-strong bg-surface-1 p-4 text-left transition-colors";
				return (
					<li key={o.id}>
						{allowed ? (
							<Link
								to={newPath(o.id, target)}
								onClick={onPick}
								className={cn(shell, "hover:border-white/25 hover:bg-surface-2 focus-ring")}
							>
								{body}
							</Link>
						) : (
							<div aria-disabled="true" className={cn(shell, "opacity-50")}>
								{body}
							</div>
						)}
					</li>
				);
			})}
		</ul>
	);
}

interface Chooser {
	open: (target?: NewTarget) => void;
}

const ChooserContext = createContext<Chooser | null>(null);

/** Holds the chooser dialog for the whole app, so every New button opens the same one. */
export function NewChooserProvider({ children }: { children: ReactNode }) {
	const [state, setState] = useState<{ open: boolean; target?: NewTarget }>({ open: false });
	const open = useCallback((target?: NewTarget) => setState({ open: true, target }), []);
	const value = useMemo(() => ({ open }), [open]);
	return (
		<ChooserContext value={value}>
			{children}
			<Dialog open={state.open} onOpenChange={(next) => setState((s) => ({ ...s, open: next }))}>
				{state.open ? (
					<DialogContent
						size="xl"
						title="What do you want to create?"
						description="Pick one. You can add a database and a domain on the next screen."
					>
						<NewCards
							target={state.target}
							onPick={() => setState((s) => ({ ...s, open: false }))}
						/>
					</DialogContent>
				) : null}
			</Dialog>
		</ChooserContext>
	);
}

function useNewChooser(): Chooser | null {
	return use(ChooserContext);
}

/**
 * The New button. With the chooser mounted it opens the dialog; without it (a page rendered on its own) it is a
 * link to the New page, which shows the same cards.
 */
export function NewButton({
	target,
	label = "New",
	variant = "primary",
	size,
	className,
}: {
	target?: NewTarget;
	label?: string;
	variant?: ButtonProps["variant"];
	size?: ButtonProps["size"];
	className?: string;
}) {
	const chooser = useNewChooser();
	const can = useCan();
	if (can.loaded && !can("service:create") && !can("template:deploy")) return null;
	const content = (
		<>
			<Plus aria-hidden className="size-4" weight="bold" />
			<span>{label}</span>
		</>
	);
	if (!chooser) {
		return (
			<Button asChild variant={variant} size={size} className={className}>
				<Link to={newPath("chooser", target)}>{content}</Link>
			</Button>
		);
	}
	return (
		<Button
			variant={variant}
			size={size}
			className={className}
			aria-haspopup="dialog"
			onClick={() => chooser.open(target)}
		>
			{content}
		</Button>
	);
}
