import { z } from "zod";
import { PageInput } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import { deleteUpload, getUpload, listUploads } from "./service";

const Id = z.string().min(1).max(64);

/**
 * Uploaded source archives. Creating one is `POST /api/uploads` (a streamed body does not fit tRPC); everything
 * after that is here. Reading follows `service:read`, removing an archive follows `service:update`.
 */
export const uploadRouter = router({
	list: orgProcedure("service", "read")
		.input(PageInput)
		.query(({ ctx, input }) => listUploads(ctx, input)),

	get: orgProcedure("service", "read")
		.input(z.object({ id: Id }))
		.query(({ ctx, input }) => getUpload(ctx, input.id)),

	/** Refused while a service builds from the archive or a deployment is using it. */
	delete: orgProcedure("service", "update")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteUpload(ctx, input.id)),
});
