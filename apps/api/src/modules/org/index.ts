import { defineModule } from "../../module";
import { orgRouter } from "./router";

export const module = defineModule({ name: "org", router: orgRouter });
