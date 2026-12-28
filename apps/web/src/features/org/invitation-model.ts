import { z } from "zod";
import { MAX_PASSWORD, MIN_PASSWORD } from "@/features/setup/password";

export const invitationSignUpSchema = z
	.object({
		name: z.string().trim().min(1, "Enter your name.").max(100, "At most 100 characters."),
		password: z
			.string()
			.min(MIN_PASSWORD, `Use at least ${MIN_PASSWORD} characters.`)
			.max(MAX_PASSWORD, `At most ${MAX_PASSWORD} characters.`),
		confirm: z.string(),
	})
	.refine((v) => v.password === v.confirm, {
		path: ["confirm"],
		message: "The passwords do not match.",
	});
