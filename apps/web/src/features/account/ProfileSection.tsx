import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { z } from "zod";
import { FormAlert } from "@/features/org/shared-ui";
import { useMe } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { Field } from "@/ui/field";
import { Input } from "@/ui/input";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";

const nameSchema = z.string().trim().min(1, "Enter your name.").max(100, "At most 100 characters.");

export function ProfileSection() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const me = useMe();
	const [name, setName] = useState("");
	const [touched, setTouched] = useState(false);

	useEffect(() => {
		if (me.data) setName(me.data.user.name);
	}, [me.data]);

	const update = useMutation(
		trpc.me.updateProfile.mutationOptions({
			onSuccess: async () => {
				await queryClient.invalidateQueries(trpc.me.get.queryFilter());
				toast.success("Profile updated");
			},
		}),
	);

	if (me.isPending) return <Skeleton className="h-32 w-full" />;
	const user = me.data?.user;
	if (!user) return null;
	const parsed = nameSchema.safeParse(name);
	const dirty = name.trim() !== user.name;

	function submit(e: FormEvent) {
		e.preventDefault();
		setTouched(true);
		if (parsed.success && dirty) update.mutate({ name: parsed.data });
	}

	return (
		<form
			onSubmit={submit}
			noValidate
			className="flex max-w-md flex-col gap-5"
			aria-label="Profile"
		>
			{update.isError ? <FormAlert>{apiError(update.error).message}</FormAlert> : null}
			<Field
				label="Name"
				error={touched && !parsed.success ? parsed.error.issues[0]?.message : undefined}
			>
				<Input
					value={name}
					disabled={update.isPending}
					autoComplete="name"
					onChange={(e) => setName(e.target.value)}
					onBlur={() => setTouched(true)}
				/>
			</Field>
			<Field label="Email" helper="The email is your sign-in and cannot be changed here.">
				<Input readOnly value={user.email} />
			</Field>
			<div>
				<Button
					type="submit"
					variant="primary"
					loading={update.isPending}
					loadingLabel="Saving"
					disabled={!dirty}
				>
					Save profile
				</Button>
			</div>
		</form>
	);
}
