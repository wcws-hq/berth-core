import { CheckCircle, Info, SpinnerGap } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Segmented } from "@/ui/segmented";
import {
	appBuild,
	type BuildChoice,
	type BuildKind,
	buildSentence,
	type Detection,
	type GuidedDraft,
} from "./guided-model";

const KIND_OPTIONS: { value: BuildKind; label: string }[] = [
	{ value: "dockerfile", label: "Dockerfile" },
	{ value: "nixpacks", label: "Automatic" },
	{ value: "static", label: "Static website" },
];

/**
 * How the code is built, as one sentence ("We found a Dockerfile.") with a small Change link. Detection runs
 * through the Git provider; when it cannot tell, the sentence says so and the usual default, a Dockerfile,
 * stays in place.
 */
export function BuildSection({
	draft,
	detection,
	inspecting,
	onBuild,
	disabled,
}: {
	draft: GuidedDraft;
	detection: Detection | undefined;
	inspecting: boolean;
	onBuild: (next: BuildChoice | null) => void;
	disabled?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const build = appBuild(draft, detection);
	const sentence = buildSentence(draft, detection, { inspecting });
	const found = detection?.detected === true && draft.build === null;
	return (
		<div className="flex flex-col gap-4">
			<p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fg">
				{inspecting ? (
					<SpinnerGap aria-hidden className="size-4 shrink-0 animate-spin text-muted" />
				) : found ? (
					<CheckCircle aria-hidden className="size-4 shrink-0 text-accent" weight="fill" />
				) : (
					<Info aria-hidden className="size-4 shrink-0 text-muted" />
				)}
				<span role="status">{sentence}</span>
				<Button
					variant="link"
					size="sm"
					aria-expanded={open}
					disabled={disabled}
					onClick={() => setOpen((v) => !v)}
				>
					{open ? "Done" : "Change"}
				</Button>
			</p>
			{open ? (
				<div className="flex flex-col gap-4 rounded-lg border border-line-strong bg-surface-1 p-4">
					<Segmented<BuildKind>
						label="How to build"
						value={build.kind}
						disabled={disabled}
						options={KIND_OPTIONS}
						onValueChange={(kind) => onBuild({ ...build, kind })}
					/>
					{build.kind === "dockerfile" ? (
						<Field label="Dockerfile path" helper="Relative to the top of the repository.">
							<Input
								mono
								value={build.dockerfilePath}
								disabled={disabled}
								autoCapitalize="none"
								spellCheck={false}
								onChange={(e) => onBuild({ ...build, dockerfilePath: e.target.value })}
							/>
						</Field>
					) : null}
					{build.kind === "static" ? (
						<Field
							label="Folder to publish"
							helper="The folder with index.html. Use . for the top."
						>
							<Input
								mono
								value={build.publishDir}
								disabled={disabled}
								autoCapitalize="none"
								spellCheck={false}
								onChange={(e) => onBuild({ ...build, publishDir: e.target.value })}
							/>
						</Field>
					) : null}
					{build.kind === "nixpacks" ? (
						<p className="text-xs text-muted">
							Berth looks at your code, picks the right tools and builds it. No Dockerfile needed.
						</p>
					) : null}
					{draft.build !== null ? (
						<Button variant="ghost" size="sm" className="w-fit" onClick={() => onBuild(null)}>
							Use what was found
						</Button>
					) : null}
				</div>
			) : null}
		</div>
	);
}
