import { ArrowSquareOut, Check, Cloud, Cube, WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RuntimeKind } from "@wcws/shared";
import { motion, useReducedMotion } from "motion/react";
import { type FormEvent, useEffect, useState } from "react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { CodeBlock } from "@/ui/code-block";
import { CopyButton } from "@/ui/copy-button";
import { Dialog, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { RadioGroup, RadioItem } from "@/ui/radio-group";
import {
	DEFAULT_KUBECONFIG,
	findEnrolledNode,
	joinCommands,
	RUNTIME_LABEL,
	tokenCountdown,
} from "./node-model";

interface Minted {
	token: string;
	expiresAt: string;
	name: string;
	runtime: RuntimeKind;
	kubeconfig: string;
	context: string;
	mintedAt: number;
}

const RUNTIME_CHOICES: { value: RuntimeKind; blurb: string; icon: typeof Cube }[] = [
	{
		value: "docker",
		blurb: "A Linux server running the Docker Engine. Berth starts its own edge proxy on it.",
		icon: Cube,
	},
	{
		value: "kubernetes",
		blurb:
			"An existing cluster. The agent applies Deployments, Services and Ingresses with a limited service account.",
		icon: Cloud,
	},
];

export function AddNodeDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{open ? <Body onClose={() => onOpenChange(false)} /> : null}
		</Dialog>
	);
}

function Body({ onClose }: { onClose: () => void }) {
	const [minted, setMinted] = useState<Minted | null>(null);
	return (
		<DialogContent
			size="lg"
			title={minted ? `Connect ${minted.name}` : "Add a server or cluster"}
			description={
				minted
					? "Run the command below on the machine. The agent enrolls once, then keeps a connection open to this control plane."
					: "Choose what you are connecting. You get a single-use join token that expires in 15 minutes."
			}
			// The join token exists only in this dialog, so it must not close by accident.
			onInteractOutside={(e) => e.preventDefault()}
		>
			{minted ? (
				<Connect minted={minted} onClose={onClose} />
			) : (
				<CreateForm onMinted={setMinted} onCancel={onClose} />
			)}
		</DialogContent>
	);
}

function CreateForm({
	onMinted,
	onCancel,
}: {
	onMinted: (m: Minted) => void;
	onCancel: () => void;
}) {
	const trpc = useTRPC();
	const [name, setName] = useState("");
	const [runtime, setRuntime] = useState<RuntimeKind>("docker");
	const [kubeconfig, setKubeconfig] = useState("");
	const [context, setContext] = useState("");
	const [error, setError] = useState<string | null>(null);
	const create = useMutation(trpc.node.createEnrollToken.mutationOptions());

	async function submit(e: FormEvent) {
		e.preventDefault();
		const trimmed = name.trim();
		if (trimmed === "") {
			setError("Give the server a name, for example edge-frankfurt-1.");
			return;
		}
		setError(null);
		try {
			const result = await create.mutateAsync({ name: trimmed, runtime });
			onMinted({
				token: result.token,
				expiresAt: result.expiresAt,
				name: trimmed,
				runtime,
				kubeconfig,
				context,
				mintedAt: Date.now(),
			});
		} catch (err) {
			setError(apiError(err).message);
		}
	}

	return (
		<form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-5">
			<p
				data-testid="single-server-note"
				className="rounded-lg border border-line-strong bg-white/[0.03] p-3.5 text-[13px] text-muted"
			>
				Most installs run apps on the same server as Berth, so you do not need to add a server to
				get started: deploy to the server tagged This server. Add another server when you want apps
				to run on a different machine.
			</p>
			<Field
				label="Name"
				required
				helper="Shown in the server list and used when you place a service."
			>
				<Input
					value={name}
					autoFocus
					autoComplete="off"
					placeholder="edge-frankfurt-1"
					maxLength={64}
					onChange={(e) => setName(e.target.value)}
				/>
			</Field>
			<fieldset className="m-0 border-0 p-0">
				<legend className="mb-2 text-[13px] font-medium text-fg">Runtime</legend>
				<RadioGroup
					value={runtime}
					onValueChange={(v) => setRuntime(v as RuntimeKind)}
					className="gap-3 sm:grid-cols-2"
				>
					{RUNTIME_CHOICES.map((c) => (
						<div
							key={c.value}
							className={cn(
								"rounded-lg border p-3.5 transition-colors",
								runtime === c.value ? "border-accent-line bg-accent-soft/40" : "border-line-strong",
							)}
						>
							<RadioItem
								value={c.value}
								label={
									<span className="inline-flex items-center gap-2 font-medium">
										<c.icon aria-hidden className="size-4 text-accent" />
										{RUNTIME_LABEL[c.value]}
									</span>
								}
								description={c.blurb}
							/>
						</div>
					))}
				</RadioGroup>
			</fieldset>
			{runtime === "kubernetes" ? (
				<div className="grid gap-4 sm:grid-cols-2">
					<Field label="Kubeconfig path" helper="On the machine that will run the agent.">
						<Input
							value={kubeconfig}
							mono
							placeholder={DEFAULT_KUBECONFIG}
							autoComplete="off"
							onChange={(e) => setKubeconfig(e.target.value)}
						/>
					</Field>
					<Field label="Context" helper="Needed when the file holds several clusters.">
						<Input
							value={context}
							mono
							placeholder="prod-eu"
							autoComplete="off"
							onChange={(e) => setContext(e.target.value)}
						/>
					</Field>
				</div>
			) : null}
			{error ? (
				<p role="alert" className="text-[13px] text-danger">
					{error}
				</p>
			) : null}
			<DialogFooter>
				<Button variant="ghost" onClick={onCancel}>
					Cancel
				</Button>
				<Button type="submit" variant="primary" loading={create.isPending}>
					Create join token
				</Button>
			</DialogFooter>
		</form>
	);
}

function useNow(ms: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const t = window.setInterval(() => setNow(Date.now()), ms);
		return () => window.clearInterval(t);
	}, [ms]);
	return now;
}

function Connect({ minted, onClose }: { minted: Minted; onClose: () => void }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const now = useNow(1000);
	const left = tokenCountdown(minted.expiresAt, now);
	const commands = joinCommands(minted.token, minted.runtime, minted);

	// Poll until the agent has enrolled and its socket is up.
	const nodes = useQuery({
		...trpc.node.list.queryOptions({ limit: 100 }),
		refetchInterval: 2500,
		staleTime: 0,
	});
	const found = findEnrolledNode(nodes.data?.items ?? [], minted.name, minted.mintedAt);
	const online = found?.status === "online" ? found : undefined;
	useEffect(() => {
		if (online) void queryClient.invalidateQueries(trpc.node.pathFilter());
	}, [online, queryClient, trpc.node]);

	if (online) return <Connected id={online.id} name={online.name} onClose={onClose} />;

	return (
		<div className="flex flex-col gap-5">
			<div className="rounded-lg border border-warn/30 bg-warn-soft/30 px-3.5 py-3">
				<p className="flex items-center gap-2 text-[13px] font-medium text-fg">
					<WarningCircle aria-hidden className="size-4 text-warn" />
					This token is shown once
				</p>
				<p className="mt-1 text-xs text-muted">
					Only a hash is stored, so it cannot be shown again. It works for one enrollment
					{left ? (
						<>
							{" "}
							and expires in <span className="num text-fg">{left}</span>.
						</>
					) : (
						<> and has expired. Close this dialog and create a new one.</>
					)}
				</p>
			</div>

			<div className="flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5">
				<p className="flex items-center gap-2.5 text-[13px] text-muted" role="status">
					<span className="relative flex size-2">
						<span className="absolute inset-0 rounded-full bg-accent animate-pulse-ring motion-reduce:hidden" />
						<span className="relative size-2 rounded-full bg-accent" />
					</span>
					{found
						? `${found.name} enrolled. Waiting for its connection`
						: `Waiting for ${minted.name} to connect`}
				</p>
				<Button variant="ghost" onClick={onClose}>
					Close
				</Button>
			</div>

			<div>
				<p className="eyebrow mb-1.5">Join token</p>
				<div className="flex items-center gap-2 rounded-md border bg-black px-3 py-2">
					<code className="num min-w-0 flex-1 truncate text-xs text-fg" title="Join token">
						{minted.token}
					</code>
					<CopyButton value={minted.token} label="Copy join token" />
				</div>
			</div>

			<div className="flex flex-col gap-3">
				<p className="eyebrow">
					On the {minted.runtime === "docker" ? "server" : "machine with cluster access"}
				</p>
				<CodeBlock code={commands.enroll} language="bash" title="1. Enroll" wrap />
				<CodeBlock code={commands.run} language="bash" title="2. Start the agent" />
				<p className="text-xs text-muted">
					Add <code className="num text-fg">--data-dir &lt;dir&gt;</code> to keep the agent identity
					somewhere other than <code className="num text-fg">./data</code>. The token is read from
					the environment so it stays out of the process list. Run the agent under a process manager
					such as systemd so it restarts with the machine.
				</p>
			</div>

			{minted.runtime === "kubernetes" ? (
				<div className="rounded-lg border bg-surface-1 px-3.5 py-3 text-xs text-muted">
					<p className="text-[13px] font-medium text-fg">Cluster permissions</p>
					<p className="mt-1">
						The agent acts through a service account with the minimum rules it needs. Create it
						first with{" "}
						<code className="num text-fg">kubectl apply -f deploy/k8s/agent-rbac.yaml</code>. The
						rules and the residual risk of sharing a cluster are explained in{" "}
						<code className="num text-fg">deploy/k8s/README.md</code>.
					</p>
				</div>
			) : null}
		</div>
	);
}

function Connected({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
	const reduce = useReducedMotion();
	return (
		<div className="flex flex-col items-center gap-4 py-6 text-center" role="status">
			<div className="relative grid size-14 place-items-center">
				{reduce ? null : (
					<motion.span
						aria-hidden
						className="absolute inset-0 rounded-full border border-accent-line"
						initial={{ scale: 0.6, opacity: 0.9 }}
						animate={{ scale: 1.8, opacity: 0 }}
						transition={{ duration: 1.1, ease: "easeOut" }}
					/>
				)}
				<motion.span
					className="grid size-14 place-items-center rounded-full border border-accent-line bg-accent-soft text-accent"
					initial={reduce ? false : { scale: 0.5, opacity: 0 }}
					animate={{ scale: 1, opacity: 1 }}
					transition={{ type: "spring", stiffness: 380, damping: 18 }}
				>
					<Check aria-hidden size={24} weight="bold" />
				</motion.span>
			</div>
			<div>
				<h3 className="text-[15px] font-medium text-fg">{name} is online</h3>
				<p className="mt-1 max-w-[44ch] text-[13px] text-muted">
					The agent connected and the edge proxy is being prepared. You can place services on it
					now.
				</p>
			</div>
			<div className="flex gap-2">
				<Button variant="ghost" onClick={onClose}>
					Done
				</Button>
				<Button asChild variant="primary" trailingIcon={<ArrowSquareOut className="size-4" />}>
					<Link to={`/nodes/${id}`} onClick={onClose}>
						Open server
					</Link>
				</Button>
			</div>
		</div>
	);
}
