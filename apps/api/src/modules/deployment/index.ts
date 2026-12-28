import { defineModule } from "../../module";
import { deploymentRouter } from "./router";

export const module = defineModule({ name: "deployment", router: deploymentRouter });
