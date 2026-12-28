import { Eye, EyeSlash } from "@phosphor-icons/react";
import { useState } from "react";
import { Input, type InputProps } from "./input";

/** Input with a visibility toggle. The toggle is a real button, reachable by keyboard. */
export function PasswordInput(props: Omit<InputProps, "type" | "trailing">) {
	const [visible, setVisible] = useState(false);
	return (
		<Input
			{...props}
			type={visible ? "text" : "password"}
			trailing={
				<button
					type="button"
					aria-label={visible ? "Hide password" : "Show password"}
					aria-pressed={visible}
					onClick={() => setVisible((v) => !v)}
					className="-mr-1 grid size-6 place-items-center rounded-md text-muted transition-colors hover:text-fg focus-ring"
				>
					{visible ? <EyeSlash className="size-4" /> : <Eye className="size-4" />}
				</button>
			}
		/>
	);
}
