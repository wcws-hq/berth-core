import { Demo, Section } from "../Section";

const SURFACES = [
	["bg", "#000000", "bg-bg"],
	["surface-1", "#0a0a0a", "bg-surface-1"],
	["surface-2", "#111111", "bg-surface-2"],
	["surface-3", "#181818", "bg-surface-3"],
] as const;

const STATE = [
	["accent", "bg-accent"],
	["success", "bg-success"],
	["warn", "bg-warn"],
	["danger", "bg-danger"],
	["info", "bg-info"],
] as const;

export function Foundations() {
	return (
		<Section
			id="foundations"
			title="Foundations"
			description="Dark only. The canvas is true black; surfaces step up by a few percent and are separated by hairlines. Mint is the only accent."
		>
			<Demo
				label="Surfaces"
				className="gap-0 divide-x divide-line overflow-hidden rounded-lg border"
			>
				{SURFACES.map(([name, hex, cls]) => (
					<div key={name} className={`${cls} h-24 w-32 p-3 sm:w-40`}>
						<p className="text-xs text-fg">{name}</p>
						<p className="num text-[11px] text-faint">{hex}</p>
					</div>
				))}
			</Demo>
			<Demo label="Accent and state colours (state only)">
				{STATE.map(([name, cls]) => (
					<div key={name} className="flex items-center gap-2 text-xs text-muted">
						<span className={`${cls} size-4 rounded-full`} />
						{name}
					</div>
				))}
			</Demo>
			<Demo label="Type (Geist, numbers in Geist Mono)" className="items-end gap-x-10">
				<div>
					<p className="text-[1.625rem] font-semibold tracking-tight text-fg">Deployments</p>
					<p className="text-[15px] font-medium text-fg">Rolling update in progress</p>
					<p className="text-[13px] text-muted">storefront-api is serving 3 of 3 replicas.</p>
					<p className="text-xs text-faint">Last checked 12 seconds ago</p>
				</div>
				<div>
					<p className="num text-[28px] leading-none font-medium tracking-tight text-fg">1,284.6</p>
					<p className="num mt-1 text-xs text-muted">sha256:4be71a09c3e2 / 212.6 MB / 41 ms</p>
					<p className="eyebrow mt-3">Eyebrow label</p>
				</div>
			</Demo>
		</Section>
	);
}
