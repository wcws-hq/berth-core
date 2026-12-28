import { defineModule } from "../../module";
import { mergeRouters } from "../../trpc";
import { environmentCloneRouter } from "./clone";
import { environmentRouter } from "./router";

export const module = defineModule({
	name: "environment",
	router: mergeRouters(environmentRouter, environmentCloneRouter),
});
