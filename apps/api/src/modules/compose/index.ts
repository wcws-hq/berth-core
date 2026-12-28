import { defineModule } from "../../module";
import { composeRouter } from "./router";

export const module = defineModule({ name: "compose", router: composeRouter });
