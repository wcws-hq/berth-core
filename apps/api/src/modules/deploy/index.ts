import { AppError } from "@wcws/shared";
import { defineModule } from "../../module";
import { deployEngineRunning } from "./engine";
import { deployRouter } from "./router";

export { deployEngineRunning, startDeployEngine, stopDeployEngine } from "./engine";
export { mountDeployHookRoutes } from "./hook-http";

export const module = defineModule({
	name: "deploy",
	router: deployRouter,
	health: async () => {
		if (!deployEngineRunning()) throw new AppError("INTERNAL", "The deploy engine is not running.");
	},
});
