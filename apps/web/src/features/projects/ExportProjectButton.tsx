import { DownloadSimple } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { toast } from "@/ui/toast";
import { exportFileName, serializeBundle } from "./bundle-model";

function download(name: string, text: string) {
	const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	a.click();
	URL.revokeObjectURL(url);
}

/**
 * Downloads the project as `<slug>.wcws.json`. The bundle holds structure only: secret values, tokens and
 * node ids are never in it, so the file is safe to keep in a repository or share.
 */
export function ExportProjectButton({ projectId, slug }: { projectId: string; slug: string }) {
	const trpc = useTRPC();
	const exporting = useMutation(
		trpc.project.export.mutationOptions({
			onSuccess: (bundle) => {
				download(exportFileName(slug), serializeBundle(bundle));
				toast.success("Project exported", {
					description: `${exportFileName(slug)} has no secret values.`,
				});
			},
			onError: (e) =>
				toast.error("Could not export the project", { description: apiError(e).message }),
		}),
	);
	return (
		<Button
			variant="outline"
			loading={exporting.isPending}
			leadingIcon={<DownloadSimple className="size-4" />}
			onClick={() => exporting.mutate({ projectId })}
		>
			Export
		</Button>
	);
}
