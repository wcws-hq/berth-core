import { defineModule } from "../../module";
import { uploadRouter } from "./router";

export const module = defineModule({ name: "upload", router: uploadRouter });

export { mountUploadRoutes } from "./http";
export { startUploadCleanup } from "./service";
