import { ArrowRight, Fingerprint, Plus, Trash, X } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/ui/button";
import { Checkbox } from "@/ui/checkbox";
import { Combobox } from "@/ui/combobox";
import { Field } from "@/ui/field";
import { IconButton } from "@/ui/icon-button";
import { Input, Textarea } from "@/ui/input";
import { Label } from "@/ui/label";
import { MagneticAction } from "@/ui/magnetic-action";
import { PasswordInput } from "@/ui/password-input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import { Demo, Section } from "../Section";
import { COMBO_OPTIONS } from "../sample-data";

export function Controls() {
	const [node, setNode] = useState("fra-edge-01");
	const [strategy, setStrategy] = useState("rolling");
	const [busy, setBusy] = useState(false);

	function fakeSave() {
		setBusy(true);
		window.setTimeout(() => setBusy(false), 1600);
	}

	return (
		<Section
			id="controls"
			title="Buttons and form controls"
			description="Sizes sm, md, lg. Every control has hover, active (pressed), focus-visible, disabled and loading or invalid states."
		>
			<Demo label="Button variants">
				<Button variant="primary">Deploy</Button>
				<Button variant="secondary">Redeploy</Button>
				<Button variant="outline">View logs</Button>
				<Button variant="ghost">Cancel</Button>
				<Button variant="danger" leadingIcon={<Trash className="size-4" />}>
					Delete service
				</Button>
				<Button variant="link">Read the docs</Button>
			</Demo>
			<Demo label="Sizes, icons, states">
				<Button variant="primary" size="sm">
					Small
				</Button>
				<Button variant="primary" size="md" leadingIcon={<Plus className="size-4" />}>
					New project
				</Button>
				<Button variant="primary" size="lg" trailingIcon={<ArrowRight className="size-4" />}>
					Continue
				</Button>
				<Button variant="secondary" loading loadingLabel="Deploying">
					Deploy
				</Button>
				<Button variant="secondary" disabled>
					Disabled
				</Button>
				<Button variant="outline" loading={busy} loadingLabel="Saving" onClick={fakeSave}>
					Click to load
				</Button>
				<IconButton label="Dismiss" icon={<X />} />
				<IconButton label="Passkey" icon={<Fingerprint />} variant="outline" />
				<IconButton label="Delete" icon={<Trash />} variant="solid" shortcut="D" />
			</Demo>
			<Demo label="Magnetic primary button">
				<MagneticAction padding={56} limit={8}>
					<Button variant="primary" size="lg">
						Deploy to production
					</Button>
				</MagneticAction>
			</Demo>

			<div className="grid gap-x-10 gap-y-6 md:grid-cols-2">
				<Field label="Service name" helper="Lowercase letters, digits and dashes." required>
					<Input placeholder="storefront-api" mono />
				</Field>
				<Field label="Service name" error="Names cannot start with a dash.">
					<Input defaultValue="-storefront" mono />
				</Field>
				<Field label="Password">
					<PasswordInput placeholder="At least 12 characters" />
				</Field>
				<Field label="Disabled">
					<Input disabled value="Managed by the control plane" readOnly />
				</Field>
				<Field label="Target node" helper="Search by name or region.">
					<Combobox
						options={COMBO_OPTIONS}
						value={node}
						onValueChange={setNode}
						searchPlaceholder="Search nodes"
					/>
				</Field>
				<Field label="Strategy">
					<Select
						value={strategy}
						onValueChange={setStrategy}
						options={[
							{ value: "recreate", label: "Recreate" },
							{ value: "rolling", label: "Rolling", hint: "default" },
							{ value: "bluegreen", label: "Blue / green" },
							{ value: "canary", label: "Canary" },
						]}
					/>
				</Field>
				<div className="md:col-span-2">
					<Field label="Environment variables" helper="One KEY=value per line.">
						<Textarea mono placeholder={"NODE_ENV=production\nPORT=8080"} />
					</Field>
				</div>
			</div>

			<div className="grid gap-8 md:grid-cols-3">
				<Demo label="Switch" className="flex-col items-start">
					<div className="flex items-center gap-2.5">
						<Switch id="sw1" defaultChecked />
						<Label htmlFor="sw1">Auto rollback</Label>
					</div>
					<div className="flex items-center gap-2.5">
						<Switch id="sw2" />
						<Label htmlFor="sw2">Scan images</Label>
					</div>
					<div className="flex items-center gap-2.5">
						<Switch id="sw3" disabled />
						<Label htmlFor="sw3">Locked by policy</Label>
					</div>
				</Demo>
				<Demo label="Checkbox" className="flex-col items-start">
					<div className="flex items-center gap-2.5">
						<Checkbox id="cb1" defaultChecked />
						<Label htmlFor="cb1">Preview deployments</Label>
					</div>
					<div className="flex items-center gap-2.5">
						<Checkbox id="cb2" />
						<Label htmlFor="cb2">Notify on failure</Label>
					</div>
					<div className="flex items-center gap-2.5">
						<Checkbox id="cb3" checked="indeterminate" />
						<Label htmlFor="cb3">Some environments</Label>
					</div>
				</Demo>
				<Demo label="Radio group" className="flex-col items-start">
					<RadioGroup defaultValue="docker">
						<RadioItem value="docker" label="Docker node" description="Single host, Traefik edge" />
						<RadioItem
							value="k8s"
							label="Kubernetes cluster"
							description="Ingress and NetworkPolicy"
						/>
					</RadioGroup>
				</Demo>
			</div>
		</Section>
	);
}
