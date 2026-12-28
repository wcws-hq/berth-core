import { defineModule } from "../../module";
import { roleRouter } from "./router";

export const module = defineModule({ name: "role", router: roleRouter });
