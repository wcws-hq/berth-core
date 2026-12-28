import {
	ArrowClockwise,
	LockKey,
	ShieldWarning,
	Terminal as TerminalIcon,
	X,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { ServiceTabContext } from "@/features/services/service-context";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { SectionHeader } from "@/ui/section-header";
import { StatusDot } from "@/ui/status-dot";
import {
	TerminalConnection,
	type TerminalMode,
	type TerminalPhase,
	terminalUrl,
} from "./terminal-client";

/** OLED black with the design tokens' semantic colours (xterm needs plain hex values). */
const THEME = {
	background: "#000000",
	foreground: "#f4f4f5",
	cursor: "#4ce3a0",
	cursorAccent: "#000000",
	selectionBackground: "rgba(76, 227, 160, 0.28)",
	black: "#18181b",
	red: "#ff6367",
	green: "#6fda75",
	yellow: "#f7c243",
	blue: "#74c2ee",
	magenta: "#c4a1ff",
	cyan: "#4ce3a0",
	white: "#d4d4d8",
	brightBlack: "#71717a",
	brightRed: "#ff8a8d",
	brightGreen: "#93e698",
	brightYellow: "#fbd470",
	brightBlue: "#9ad4f4",
	brightMagenta: "#d6bcff",
	brightCyan: "#7aebb9",
	brightWhite: "#fafafa",
} as const;

const FONT = '"Geist Mono Variable", ui-monospace, "SF Mono", Menlo, monospace';

export function AuditNotice({ target = "container" }: { target?: "container" | "database" }) {
	return (
		<div className="flex gap-3 rounded-lg border border-warn/30 bg-warn-soft/30 px-4 py-3">
			<ShieldWarning aria-hidden className="mt-0.5 size-4 shrink-0 text-warn" />
			<div className="text-[13px]">
				<p className="font-medium text-fg">Terminal sessions are audited</p>
				<p className="mt-1 max-w-[70ch] text-muted">
					{target === "database"
						? "This is direct access to the data. Changes here change the database."
						: "Changes here are not tracked by revisions and are lost when the container is replaced."}{" "}
					Closes after 15 minutes idle or 60 minutes total.
				</p>
			</div>
		</div>
	);
}

function phaseView(phase: TerminalPhase): {
	tone: "muted" | "warn" | "success" | "danger";
	text: string;
} {
	switch (phase.phase) {
		case "idle":
		case "connecting":
			return { tone: "warn", text: "Connecting" };
		case "connected":
			return { tone: "success", text: `Connected, ${phase.shell}` };
		case "closed":
			return { tone: phase.clean ? "muted" : "warn", text: phase.message };
		case "failed":
			return { tone: "danger", text: phase.message };
	}
}

export function TerminalSession({
	serviceId,
	mode = "shell",
	onReconnect,
	onClose,
}: {
	serviceId: string;
	mode?: TerminalMode;
	onReconnect: () => void;
	onClose: () => void;
}) {
	const host = useRef<HTMLElement>(null);
	const [phase, setPhase] = useState<TerminalPhase>({ phase: "connecting" });

	useEffect(() => {
		const element = host.current;
		if (!element) return;
		let disposed = false;
		let teardown = () => {};

		void (async () => {
			// xterm is ~300 KB and only this tab needs it, so it loads on demand instead of joining the page chunk.
			const [{ Terminal }, { FitAddon }] = await Promise.all([
				import("@xterm/xterm"),
				import("@xterm/addon-fit"),
				import("@xterm/xterm/css/xterm.css"),
			]);
			if (disposed) return;
			const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
			const term = new Terminal({
				theme: THEME,
				fontFamily: FONT,
				fontSize: 13,
				lineHeight: 1.25,
				cursorBlink: !reduceMotion,
				scrollback: 5000,
				allowProposedApi: false,
			});
			const fit = new FitAddon();
			term.loadAddon(fit);
			term.open(element);
			fit.fit();

			const conn = new TerminalConnection({
				onFrame: (frame) => {
					if (frame.type === "output") term.write(frame.data);
					else if (frame.type === "ready") conn.resize(term.cols, term.rows);
					else if (frame.type === "exit" || frame.type === "error") {
						term.write(`\r\n\x1b[2m[${frame.message}]\x1b[0m\r\n`);
					}
				},
				onState: (state) => {
					if (!disposed) setPhase(state);
				},
			});
			term.onData((data) => conn.input(data));
			term.onResize(({ cols, rows }) => conn.resize(cols, rows));
			const observer = new ResizeObserver(() => {
				try {
					fit.fit();
				} catch {
					// The element is detached while the tab is closing.
				}
			});
			observer.observe(element);
			conn.connect(
				terminalUrl(window.location, serviceId, { cols: term.cols, rows: term.rows }, mode),
			);
			term.focus();
			teardown = () => {
				observer.disconnect();
				conn.close();
				term.dispose();
			};
		})();

		return () => {
			disposed = true;
			teardown();
		};
	}, [serviceId, mode]);

	const view = phaseView(phase);
	const ended = phase.phase === "closed" || phase.phase === "failed";

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<p className="flex min-w-0 items-center gap-2 text-xs text-muted" role="status">
					<StatusDot tone={view.tone} live={phase.phase === "connected"} />
					<span className="truncate">{view.text}</span>
					{phase.phase === "connected" ? (
						<span className="hidden text-faint sm:inline">
							Closes after {Math.round(phase.idleTimeoutSec / 60)} minutes without input
						</span>
					) : null}
				</p>
				<div className="flex items-center gap-2">
					{ended ? (
						<Button
							size="sm"
							variant="primary"
							leadingIcon={<ArrowClockwise className="size-3.5" />}
							onClick={onReconnect}
						>
							{phase.phase === "failed" ? "Try again" : "Open a new session"}
						</Button>
					) : null}
					<Button
						size="sm"
						variant="ghost"
						leadingIcon={<X className="size-3.5" />}
						onClick={onClose}
					>
						{ended ? "Close" : "Disconnect"}
					</Button>
				</div>
			</div>
			<section
				ref={host}
				aria-label={mode === "engine" ? "Database terminal" : "Container terminal"}
				className="h-[min(62dvh,560px)] w-full overflow-hidden rounded-lg border bg-black p-2"
			/>
			{ended && phase.phase === "closed" ? (
				<p className="text-xs text-muted">
					A new session starts a fresh shell: running programs and your working directory are not
					restored.
				</p>
			) : null}
		</div>
	);
}

/** Interactive shell in the service's container over `/ws/terminal/:serviceId` (xterm.js). */
export function TerminalTab({ ctx }: { ctx: ServiceTabContext }) {
	const [session, setSession] = useState<number | null>(null);
	if (ctx.can.loaded && !ctx.can("terminal:exec")) {
		return (
			<div className="flex flex-col gap-5">
				<SectionHeader id="terminal" />
				<EmptyState
					variant="inline"
					tone="terminal"
					icon={LockKey}
					title="You do not have access to the terminal"
					description={
						<>
							Opening a shell in a container needs the{" "}
							<span className="num text-fg">terminal:exec</span> permission, which only owners have
							by default. An owner can grant it to a custom role.
						</>
					}
				/>
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-5">
			<SectionHeader id="terminal" />
			<AuditNotice />
			{session === null ? (
				<EmptyState
					icon={TerminalIcon}
					tone="terminal"
					title="Open a shell in this service"
					description="Starts /bin/sh in a running container of this service (or /bin/bash when there is no sh). The service must be running on an online node."
					actions={
						<Button
							variant="primary"
							leadingIcon={<TerminalIcon className="size-4" />}
							onClick={() => setSession(1)}
						>
							Open terminal
						</Button>
					}
				/>
			) : (
				<TerminalSession
					key={session}
					serviceId={ctx.service.id}
					onReconnect={() => setSession((n) => (n ?? 0) + 1)}
					onClose={() => setSession(null)}
				/>
			)}
		</div>
	);
}
