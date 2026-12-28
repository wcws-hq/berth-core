import { Command, DotsThree, Info, PencilSimple, Rocket, Trash } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { Button } from "@/ui/button";
import { CommandPalette } from "@/ui/command-palette";
import type { Command as PaletteCommand } from "@/ui/command-palette-model";
import {
	ConfirmDialog,
	Dialog,
	DialogClose,
	DialogContent,
	DialogFooter,
	DialogTrigger,
} from "@/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input } from "@/ui/input";
import { Kbd } from "@/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Sheet, SheetContent, SheetTrigger } from "@/ui/sheet";
import { toast } from "@/ui/toast";
import { Tooltip } from "@/ui/tooltip";
import { Demo, Section } from "../Section";

export function Overlays() {
	const [paletteOpen, setPaletteOpen] = useState(false);
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [autoRollback, setAutoRollback] = useState(true);

	const commands = useMemo<PaletteCommand[]>(
		() => [
			{
				id: "a",
				label: "Deploy storefront-api",
				group: "Actions",
				icon: <Rocket />,
				keywords: ["release"],
				perform: () => toast.success("Deploy queued"),
			},
			{
				id: "b",
				label: "Open deployments",
				group: "Go to",
				icon: <Info />,
				hint: "/deployments",
				perform: () => toast("Would open /deployments"),
			},
			{
				id: "c",
				label: "Rename project",
				group: "Actions",
				icon: <PencilSimple />,
				shortcut: "R",
				perform: () => toast("Rename"),
			},
		],
		[],
	);

	return (
		<Section
			id="overlays"
			title="Overlays"
			description="Radix primitives: focus is trapped and restored, Escape closes, and motion is opacity and transform only."
		>
			<Demo label="Dialog, confirm, sheet, popover, tooltip, menu, palette">
				<Dialog>
					<DialogTrigger asChild>
						<Button variant="outline">Dialog</Button>
					</DialogTrigger>
					<DialogContent
						title="Rename project"
						description="Services keep their URLs when the project is renamed."
					>
						<Field label="Project name">
							<Input defaultValue="storefront" mono />
						</Field>
						<DialogFooter>
							<DialogClose asChild>
								<Button variant="ghost">Cancel</Button>
							</DialogClose>
							<DialogClose asChild>
								<Button variant="primary">Save</Button>
							</DialogClose>
						</DialogFooter>
					</DialogContent>
				</Dialog>
				<Button variant="danger" onClick={() => setConfirmOpen(true)}>
					Confirm dialog
				</Button>
				<ConfirmDialog
					open={confirmOpen}
					onOpenChange={setConfirmOpen}
					title="Delete storefront-api?"
					description="The service, its revisions and its domains are removed. Volumes are kept for 7 days."
					confirmLabel="Delete service"
					tone="danger"
					requireText="storefront-api"
					onConfirm={() => new Promise<void>((r) => window.setTimeout(r, 900))}
				/>
				<Sheet>
					<SheetTrigger asChild>
						<Button variant="outline">Sheet</Button>
					</SheetTrigger>
					<SheetContent
						title="Deployment dpl_8fK2x"
						description="Started 3 minutes ago by Maren Okafor."
					>
						<dl className="divide-y px-5 text-[13px]">
							{[
								["Commit", "a41c9e7"],
								["Node", "fra-edge-01"],
								["Image", "sha256:4be71a09c3e2"],
								["Strategy", "rolling"],
							].map(([k, v]) => (
								<div key={k} className="flex justify-between py-3">
									<dt className="text-muted">{k}</dt>
									<dd className="num">{v}</dd>
								</div>
							))}
						</dl>
					</SheetContent>
				</Sheet>
				<Popover>
					<PopoverTrigger asChild>
						<Button variant="outline">Popover</Button>
					</PopoverTrigger>
					<PopoverContent>
						<p className="text-[13px] font-medium">Health check</p>
						<p className="mt-1 text-xs text-muted">
							GET /healthz every 10 s, 3 failures mark the replica unhealthy.
						</p>
					</PopoverContent>
				</Popover>
				<Tooltip content="Redeploy last revision" shortcut="R">
					<Button variant="outline">Tooltip</Button>
				</Tooltip>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<IconButton label="More actions" icon={<DotsThree weight="bold" />} variant="outline" />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start">
						<DropdownMenuLabel>storefront-api</DropdownMenuLabel>
						<DropdownMenuItem icon={<Rocket />} shortcut="D">
							Redeploy
						</DropdownMenuItem>
						<DropdownMenuItem icon={<PencilSimple />}>Rename</DropdownMenuItem>
						<DropdownMenuCheckboxItem checked={autoRollback} onCheckedChange={setAutoRollback}>
							Auto rollback
						</DropdownMenuCheckboxItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem icon={<Trash />} tone="danger">
							Delete
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				<Button
					variant="secondary"
					leadingIcon={<Command className="size-4" />}
					onClick={() => setPaletteOpen(true)}
				>
					Command palette <Kbd>{"\u2318"}K</Kbd>
				</Button>
				<CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} commands={commands} />
			</Demo>
		</Section>
	);
}
