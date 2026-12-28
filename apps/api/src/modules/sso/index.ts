import { defineModule } from "../../module";
import { ssoRouter } from "./router";

export const module = defineModule({ name: "sso", router: ssoRouter });
