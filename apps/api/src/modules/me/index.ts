import { defineModule } from "../../module";
import { meRouter } from "./router";

export const module = defineModule({ name: "me", router: meRouter });
