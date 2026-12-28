import { defineModule } from "../../module";
import { setupRouter } from "./router";

export const module = defineModule({ name: "setup", router: setupRouter });
