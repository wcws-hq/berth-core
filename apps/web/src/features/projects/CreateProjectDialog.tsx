import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router";
import { slugify } from "@/features/services/format";
import { apiFieldErrors } from "@/features/services/issues";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "@/ui/dialog";
import { Field } from "@/ui/field";
import { Input, Textarea } from "@/ui/input";
import { toast } from "@/ui/toast";

export interface CreateProjectDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

export function CreateProjectDialog(props: CreateProjectDialogProps) {
	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			{props.open ? <Body {...props} /> : null}
		</Dialog>
	);
}

function Body({ onOpenChange }: CreateProjectDialogProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [name, setName] = useState("");
	const [slug, setSlug] = useState<string | null>(null);
	const [description, setDescription] = useState("");
	const [errors, setErrors] = useState<Record<string, string>>({});
	const shownSlug = slug ?? slugify(name);

	const create = useMutation(
		trpc.project.create.mutationOptions({
			onSuccess: (project) => {
				void queryClient.invalidateQueries(trpc.project.pathFilter());
				toast.success("Project created", { description: project.name });
				onOpenChange(false);
				void navigate(`/projects/${project.id}`);
			},
			onError: (e) => setErrors(apiFieldErrors(apiError(e), "slug")),
		}),
	);

	function submit(e: FormEvent) {
		e.preventDefault();
		if (name.trim() === "") {
			setErrors({ name: "Give the project a name." });
			return;
		}
		setErrors({});
		create.mutate({
			name: name.trim(),
			...(shownSlug ? { slug: shownSlug } : {}),
			description: description.trim(),
		});
	}

	return (
		<DialogContent
			title="New project"
			description="A project groups the services of one product. You add environments such as production and staging next."
		>
			<form onSubmit={submit} noValidate className="flex flex-col gap-5">
				<Field label="Name" required error={errors.name ?? null}>
					<Input
						value={name}
						autoFocus
						autoComplete="off"
						placeholder="Storefront"
						onChange={(e) => setName(e.target.value)}
					/>
				</Field>
				<Field
					label="Slug"
					error={errors.slug ?? null}
					helper="Part of every container and namespace name. It cannot be changed later."
				>
					<Input
						mono
						value={shownSlug}
						autoComplete="off"
						spellCheck={false}
						placeholder="storefront"
						onChange={(e) => setSlug(e.target.value)}
					/>
				</Field>
				<Field label="Description" error={errors.description ?? null}>
					<Textarea
						rows={3}
						value={description}
						placeholder="Customer web shop, checkout API and order workers."
						onChange={(e) => setDescription(e.target.value)}
					/>
				</Field>
				{errors[""] ? (
					<p role="alert" className="text-xs text-danger">
						{errors[""]}
					</p>
				) : null}
				<DialogFooter>
					<DialogClose asChild>
						<Button variant="ghost">Cancel</Button>
					</DialogClose>
					<Button type="submit" variant="primary" loading={create.isPending}>
						Create project
					</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	);
}
