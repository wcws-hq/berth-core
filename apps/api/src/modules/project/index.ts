import { defineModule } from "../../module";
import { mergeRouters } from "../../trpc";
import { projectBundleRouter } from "./bundle-router";
import { projectRouter } from "./router";

export const module = defineModule({
	name: "project",
	router: mergeRouters(projectRouter, projectBundleRouter),
});
