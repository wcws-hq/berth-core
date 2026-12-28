import { defineModule } from "../../module";
import { templateRouter } from "./router";

export const module = defineModule({ name: "template", router: templateRouter });

export { setDeployEngine } from "./engine-port";
