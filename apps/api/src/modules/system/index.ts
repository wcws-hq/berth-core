import { defineModule } from "../../module";
import { systemRouter } from "./router";

export const module = defineModule({ name: "system", router: systemRouter });
