import { useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { NewCards } from "./NewChooser";

/** The same four cards as the New dialog, as a page, so the address /new can be linked and opened on its own. */
export function NewPage() {
	const [params] = useSearchParams();
	const projectId = params.get("project") ?? undefined;
	const environmentId = params.get("env") ?? undefined;
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
			<PageHeader
				title="What do you want to create?"
				description="Pick one. You can add a database and a domain on the next screen."
			/>
			<NewCards target={{ projectId, environmentId }} />
		</div>
	);
}
