import { defineModule } from "../../module";
import { registryRouter } from "./router";

export const module = defineModule({ name: "registry", router: registryRouter });
